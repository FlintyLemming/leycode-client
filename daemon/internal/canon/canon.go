// Package canon 复算 hub 发布快照的 checksum（写盘前完整性校验，spec §7.3 ①）。
// hub 用 JS localeCompare 排序 + JSON.stringify 序列化；本包用
// 「响应原序 / 字节序 / x-text collate(root)」三候选试配吸收排序差异，
// JSON 序列化则逐字节复刻 JSON.stringify。
package canon

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

type File struct {
	Scope      string `json:"scope"`
	Path       string `json:"path"`
	Content    string `json:"content"`
	Executable bool   `json:"executable"`
}

type Project struct {
	Slug       string `json:"slug"`
	Name       string `json:"name"`
	TargetHint string `json:"targetHint"`
}

// EscapeJSONString 复刻 ECMA-262 JSON.stringify 的字符串序列化（含双引号）。
func EscapeJSONString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(&b, `\u%04x`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

func writeFiles(b *strings.Builder, files []File) {
	b.WriteString(`"files":[`)
	for i, f := range files {
		if i > 0 {
			b.WriteByte(',')
		}
		// 键按字典序：content < executable < path < scope
		b.WriteString(`{"content":`)
		b.WriteString(EscapeJSONString(f.Content))
		b.WriteString(`,"executable":`)
		if f.Executable {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
		b.WriteString(`,"path":`)
		b.WriteString(EscapeJSONString(f.Path))
		b.WriteString(`,"scope":`)
		b.WriteString(EscapeJSONString(f.Scope))
		b.WriteByte('}')
	}
	b.WriteByte(']')
}

// BaseChecksum 对「已按某候选顺序排好」的 files 计算 base 区 checksum（导出供测试与调试日志）。
func BaseChecksum(baseURL, placeholder string, files []File) string {
	var b strings.Builder
	// 顶层键序：auth < files；auth 键序：baseUrl < mode < tokenPlaceholder
	b.WriteString(`{"auth":{"baseUrl":`)
	b.WriteString(EscapeJSONString(baseURL))
	b.WriteString(`,"mode":"newapi-token","tokenPlaceholder":`)
	b.WriteString(EscapeJSONString(placeholder))
	b.WriteString(`},`)
	writeFiles(&b, files)
	b.WriteByte('}')
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:])
}

// GroupChecksum 同上，group 区形态。
func GroupChecksum(files []File, projects []Project) string {
	var b strings.Builder
	// 顶层键序：files < projects；project 键序：name < slug < targetHint
	b.WriteByte('{')
	writeFiles(&b, files)
	b.WriteString(`,"projects":[`)
	for i, p := range projects {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`{"name":`)
		b.WriteString(EscapeJSONString(p.Name))
		b.WriteString(`,"slug":`)
		b.WriteString(EscapeJSONString(p.Slug))
		b.WriteString(`,"targetHint":`)
		b.WriteString(EscapeJSONString(p.TargetHint))
		b.WriteByte('}')
	}
	b.WriteString(`]}`)
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:])
}

type ordering struct {
	name    string
	fileCmp func(a, b File) int
	projCmp func(a, b Project) int
}

func orderings() []ordering {
	col := collate.New(language.Und)
	byteFile := func(a, b File) int {
		if a.Scope != b.Scope {
			return strings.Compare(a.Scope, b.Scope)
		}
		return strings.Compare(a.Path, b.Path)
	}
	colFile := func(a, b File) int {
		if c := col.CompareString(a.Scope, b.Scope); c != 0 {
			return c
		}
		return col.CompareString(a.Path, b.Path)
	}
	return []ordering{
		{name: "recv", fileCmp: nil, projCmp: nil}, // 保持响应原序
		{name: "bytewise", fileCmp: byteFile, projCmp: func(a, b Project) int { return strings.Compare(a.Slug, b.Slug) }},
		{name: "collate", fileCmp: colFile, projCmp: func(a, b Project) int { return col.CompareString(a.Slug, b.Slug) }},
	}
}

func applyOrder[T any](in []T, cmp func(a, b T) int) []T {
	out := make([]T, len(in))
	copy(out, in)
	if cmp != nil {
		sort.SliceStable(out, func(i, j int) bool { return cmp(out[i], out[j]) < 0 })
	}
	return out
}

// AuthFromSettings 从 base 区物化后的 .claude/settings.json 内容反推 auth。
func AuthFromSettings(files []File) (baseURL, placeholder string, err error) {
	for _, f := range files {
		if f.Path != ".claude/settings.json" {
			continue
		}
		var doc struct {
			Env map[string]any `json:"env"`
		}
		if e := json.Unmarshal([]byte(f.Content), &doc); e != nil {
			return "", "", fmt.Errorf("settings.json 非法 JSON: %w", e)
		}
		u, _ := doc.Env["ANTHROPIC_BASE_URL"].(string)
		p, _ := doc.Env["ANTHROPIC_AUTH_TOKEN"].(string)
		if u == "" || p == "" {
			return "", "", fmt.Errorf("settings.json 缺少物化的 auth env 键")
		}
		return u, p, nil
	}
	return "", "", fmt.Errorf("base 载荷缺少 .claude/settings.json")
}

func VerifyBase(files []File, expected string) (matched string, ok bool) {
	baseURL, placeholder, err := AuthFromSettings(files)
	if err != nil {
		return "", false
	}
	for _, o := range orderings() {
		if BaseChecksum(baseURL, placeholder, applyOrder(files, o.fileCmp)) == expected {
			return o.name, true
		}
	}
	return "", false
}

func VerifyGroup(files []File, projects []Project, expected string) (matched string, ok bool) {
	for _, o := range orderings() {
		if GroupChecksum(applyOrder(files, o.fileCmp), applyOrder(projects, o.projCmp)) == expected {
			return o.name, true
		}
	}
	return "", false
}
