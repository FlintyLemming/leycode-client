package applier

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"sort"
	"strings"

	"leycode-daemon/internal/canon"
	"leycode-daemon/internal/hubapi"
)

// ErrChecksumMismatch：写盘前完整性校验失败——整区放弃、调用侧记 audit error、不回执。
var ErrChecksumMismatch = errors.New("checksum 校验不符（三候选排序均不匹配）")

type RegionInput struct {
	Region      string // "base" | "group"
	ProfileID   int64
	RevisionID  int64
	Checksum    string
	Files       []hubapi.ConfigFile
	Projects    []hubapi.ConfigProject
	NewapiToken string // 仅 base 区可能非空；禁止入日志
}

type Outcome struct {
	Result        string // changed | noop | partial | fail
	Changed       bool
	AppliedScopes []string
	PendingScopes []string
	FolderErrors  map[string]string // "<slug>|<root>" → 错误消息
	Restores      []RestoreOutcome
	Detail        string
}

func toCanon(fs []hubapi.ConfigFile) []canon.File {
	out := make([]canon.File, len(fs))
	for i, f := range fs {
		out[i] = canon.File{Scope: f.Scope, Path: f.Path, Content: f.Content, Executable: f.Executable}
	}
	return out
}

func modeFor(region, relPath string, executable bool) os.FileMode {
	switch {
	case executable:
		return 0o700
	case region == "base" && relPath == ".claude/settings.json":
		return 0o600 // 唯一含密钥的文件
	default:
		return 0o644
	}
}

// Apply 对一个区跑完整流水；返回 ErrChecksumMismatch 时 Outcome 无意义。
func Apply(log *slog.Logger, in RegionInput, homeDir string, mappings map[string][]string,
	prevProjects []string, prevMappings map[string][]string, rollback bool) (Outcome, error) {

	// ① 写盘前校验（占位符形态，spec §7.3）
	if in.Region == "base" {
		if matched, ok := canon.VerifyBase(toCanon(in.Files), in.Checksum); !ok {
			log.Error("base 区 checksum 校验失败", "expected", in.Checksum)
			return Outcome{}, ErrChecksumMismatch
		} else {
			log.Debug("base checksum 校验通过", "ordering", matched)
		}
		return applyBase(log, in, homeDir, rollback)
	}
	var cps []canon.Project
	for _, p := range in.Projects {
		cps = append(cps, canon.Project{Slug: p.Slug, Name: p.Name, TargetHint: p.TargetHint})
	}
	if matched, ok := canon.VerifyGroup(toCanon(in.Files), cps, in.Checksum); !ok {
		log.Error("group 区 checksum 校验失败", "profileId", in.ProfileID, "expected", in.Checksum)
		return Outcome{}, ErrChecksumMismatch
	} else {
		log.Debug("group checksum 校验通过", "profileId", in.ProfileID, "ordering", matched)
	}
	return applyGroup(log, in, mappings, prevProjects, prevMappings, rollback)
}

func applyBase(log *slog.Logger, in RegionInput, homeDir string, rollback bool) (Outcome, error) {
	// 占位符与 token 前置检查（不写半成品）
	placeholder := ""
	for _, f := range in.Files {
		if f.Path == ".claude/settings.json" {
			var doc struct {
				Env map[string]any `json:"env"`
			}
			_ = json.Unmarshal([]byte(f.Content), &doc)
			placeholder, _ = doc.Env["ANTHROPIC_AUTH_TOKEN"].(string)
		}
	}
	needToken := placeholder != "" && strings.Contains(placeholder, "${")
	if needToken && in.NewapiToken == "" {
		log.Warn("base 区无可用 newapi token，跳过落盘", "revisionId", in.RevisionID)
		return Outcome{Result: "fail", Detail: "无可用 new-api token（关联未确认或无有效 key），未写入任何文件"}, nil
	}
	planned := make([]PlannedFile, 0, len(in.Files))
	for _, f := range in.Files {
		content := f.Content
		if f.Path == ".claude/settings.json" && needToken {
			content = strings.ReplaceAll(content, placeholder, in.NewapiToken)
		}
		planned = append(planned, PlannedFile{RelPath: f.Path, Content: []byte(content), Mode: modeFor("base", f.Path, f.Executable)})
	}
	res := applyFolder(log, homeDir, Manifest{Region: "base", Checksum: in.Checksum}, planned, rollback)
	out := Outcome{FolderErrors: map[string]string{}}
	if res.Restore != nil {
		out.Restores = append(out.Restores, *res.Restore)
	}
	if res.Err != nil {
		out.Result = "fail"
		out.FolderErrors["global|"+homeDir] = res.Err.Error()
		out.Detail = res.Err.Error()
		return out, nil
	}
	out.Changed = res.Changed
	if res.Changed {
		out.Result = "changed"
	} else {
		out.Result = "noop"
	}
	out.AppliedScopes = []string{"global"}
	out.Detail = fmt.Sprintf("home 落盘 %d 文件", len(planned))
	return out, nil
}

func applyGroup(log *slog.Logger, in RegionInput, mappings map[string][]string,
	prevProjects []string, prevMappings map[string][]string, rollback bool) (Outcome, error) {

	out := Outcome{FolderErrors: map[string]string{}}
	filesBySlug := map[string][]hubapi.ConfigFile{}
	for _, f := range in.Files {
		filesBySlug[f.Scope] = append(filesBySlug[f.Scope], f)
	}
	current := map[string]bool{}
	anyChanged := false

	for _, p := range in.Projects {
		if !p.Enabled {
			continue
		}
		current[p.Slug] = true
		roots := mappings[p.Slug]
		if len(roots) == 0 {
			out.PendingScopes = append(out.PendingScopes, p.Slug)
			log.Info("项目未映射文件夹，转 pending", "profileId", in.ProfileID, "slug", p.Slug)
			continue
		}
		planned := make([]PlannedFile, 0, len(filesBySlug[p.Slug]))
		for _, f := range filesBySlug[p.Slug] {
			planned = append(planned, PlannedFile{RelPath: f.Path, Content: []byte(f.Content), Mode: modeFor("group", f.Path, f.Executable)})
		}
		slugOK := true
		for _, root := range roots {
			res := applyFolder(log, root, Manifest{Region: "group", ProfileID: in.ProfileID, Checksum: in.Checksum}, planned, rollback)
			if res.Restore != nil {
				out.Restores = append(out.Restores, *res.Restore)
			}
			if res.Err != nil {
				slugOK = false
				out.FolderErrors[p.Slug+"|"+root] = res.Err.Error()
				continue
			}
			if res.Changed {
				anyChanged = true
			}
		}
		if slugOK {
			out.AppliedScopes = append(out.AppliedScopes, p.Slug)
		}
	}

	// 项目消失清理（spec §6.3）
	for _, slug := range prevProjects {
		if current[slug] {
			continue
		}
		for _, root := range prevMappings[slug] {
			if err := cleanFolder(log, root); err != nil {
				out.FolderErrors[slug+"|"+root] = fmt.Sprintf("清理失败: %v", err)
			} else {
				anyChanged = true
			}
		}
	}

	sort.Strings(out.AppliedScopes)
	sort.Strings(out.PendingScopes)
	out.Changed = anyChanged
	switch {
	case len(out.FolderErrors) > 0:
		out.Result = "fail"
		var parts []string
		for k, v := range out.FolderErrors {
			parts = append(parts, k+": "+v)
		}
		sort.Strings(parts)
		out.Detail = strings.Join(parts, "; ")
	case len(out.PendingScopes) > 0:
		out.Result = "partial"
		out.Detail = "待选文件夹项目: " + strings.Join(out.PendingScopes, ", ")
	case anyChanged:
		out.Result = "changed"
		out.Detail = fmt.Sprintf("%d 个项目落盘完成", len(out.AppliedScopes))
	default:
		out.Result = "noop"
		out.Detail = "内容与本地一致"
	}
	return out, nil
}
