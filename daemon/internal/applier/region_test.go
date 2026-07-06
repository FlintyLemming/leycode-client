package applier

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"leycode-daemon/internal/canon"
	"leycode-daemon/internal/hubapi"
)

func settingsContent(baseURL, ph string) string {
	b, _ := json.MarshalIndent(map[string]any{"env": map[string]string{
		"ANTHROPIC_BASE_URL": baseURL, "ANTHROPIC_AUTH_TOKEN": ph,
	}}, "", "  ")
	return string(b) + "\n"
}

func toCanonFiles(fs []hubapi.ConfigFile) []canon.File {
	out := make([]canon.File, len(fs))
	for i, f := range fs {
		out[i] = canon.File{Scope: f.Scope, Path: f.Path, Content: f.Content, Executable: f.Executable}
	}
	return out
}

func baseInput(t *testing.T, token string) RegionInput {
	files := []hubapi.ConfigFile{
		{Scope: "global", Path: ".claude/settings.json", Content: settingsContent("https://x/v1", "${LEYCODE_TOKEN}")},
		{Scope: "global", Path: ".claude/hooks/a.sh", Content: "#!/bin/sh\n", Executable: true},
	}
	ck := canon.BaseChecksum("https://x/v1", "${LEYCODE_TOKEN}", toCanonFiles(files))
	return RegionInput{Region: "base", RevisionID: 42, Checksum: ck, Files: files, NewapiToken: token}
}

func TestBaseApplyReplacesTokenAndPerms(t *testing.T) {
	home := t.TempDir()
	out, err := Apply(nopLog(), baseInput(t, "sk-real-token"), home, nil, nil, nil, true)
	if err != nil || out.Result != "changed" {
		t.Fatalf("err=%v out=%+v", err, out)
	}
	got := read(t, filepath.Join(home, ".claude/settings.json"))
	if !strings.Contains(got, "sk-real-token") || strings.Contains(got, "${LEYCODE_TOKEN}") {
		t.Fatalf("占位符未替换: %s", got)
	}
	fi, _ := os.Stat(filepath.Join(home, ".claude/settings.json"))
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("含密钥文件应 0600, got %v", fi.Mode().Perm())
	}
	fi, _ = os.Stat(filepath.Join(home, ".claude/hooks/a.sh"))
	if fi.Mode().Perm() != 0o700 {
		t.Fatal("可执行应 0700")
	}
}

func TestBaseNoTokenFailsWithoutWriting(t *testing.T) {
	home := t.TempDir()
	out, err := Apply(nopLog(), baseInput(t, ""), home, nil, nil, nil, true)
	if err != nil || out.Result != "fail" {
		t.Fatalf("无 token 应 fail: err=%v out=%+v", err, out)
	}
	if _, serr := os.Stat(filepath.Join(home, ".claude/settings.json")); !os.IsNotExist(serr) {
		t.Fatal("不得写半成品")
	}
}

func TestChecksumMismatchAborts(t *testing.T) {
	in := baseInput(t, "sk-x")
	in.Checksum = strings.Repeat("0", 64)
	home := t.TempDir()
	_, err := Apply(nopLog(), in, home, nil, nil, nil, true)
	if err != ErrChecksumMismatch {
		t.Fatalf("应返回 ErrChecksumMismatch, got %v", err)
	}
	if _, serr := os.Stat(filepath.Join(home, ".claude")); !os.IsNotExist(serr) {
		t.Fatal("校验失败不得落盘")
	}
}

func groupInput(t *testing.T) RegionInput {
	files := []hubapi.ConfigFile{
		{Scope: "pay", Path: ".claude/settings.json", Content: "{}\n"},
		{Scope: "web", Path: ".claude/rules/leycode/w.md", Content: "w\n"},
	}
	projects := []hubapi.ConfigProject{
		{Slug: "pay", Name: "支付", Enabled: true},
		{Slug: "web", Name: "Web", Enabled: true},
	}
	cf := toCanonFiles(files)
	cp := []canon.Project{{Slug: "pay", Name: "支付"}, {Slug: "web", Name: "Web"}}
	ck := canon.GroupChecksum(cf, cp)
	return RegionInput{Region: "group", ProfileID: 11, RevisionID: 57, Checksum: ck, Files: files, Projects: projects}
}

func TestGroupMultiFolderAndPartial(t *testing.T) {
	r1, r2 := t.TempDir(), t.TempDir()
	// pay 映射两个文件夹；web 未映射 → partial
	out, err := Apply(nopLog(), groupInput(t), "", map[string][]string{"pay": {r1, r2}}, nil, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	if out.Result != "partial" || len(out.PendingScopes) != 1 || out.PendingScopes[0] != "web" {
		t.Fatalf("应 partial + pending[web]: %+v", out)
	}
	if out.AppliedScopes[0] != "pay" {
		t.Fatalf("appliedScopes 应含 pay: %+v", out)
	}
	for _, r := range []string{r1, r2} {
		if read(t, filepath.Join(r, ".claude/settings.json")) != "{}\n" {
			t.Fatalf("多文件夹均应落盘: %s", r)
		}
	}
}

func TestGroupFolderFailureKeepsSuccessfulFolder(t *testing.T) {
	ok := t.TempDir()
	missing := filepath.Join(t.TempDir(), "not-exist")
	out, err := Apply(nopLog(), groupInput(t), "",
		map[string][]string{"pay": {ok, missing}, "web": {t.TempDir()}}, nil, nil, true)
	if err != nil || out.Result != "fail" {
		t.Fatalf("任一文件夹失败应区 fail: err=%v %+v", err, out)
	}
	if len(out.FolderErrors) == 0 {
		t.Fatal("应记录失败文件夹")
	}
	if _, serr := os.Stat(filepath.Join(ok, ".claude/settings.json")); serr != nil {
		t.Fatal("已成功文件夹应保留（apply 幂等，下轮重写无害）")
	}
}

func TestGroupAllEqualIsNoop(t *testing.T) {
	r := t.TempDir()
	m := map[string][]string{"pay": {r}, "web": {t.TempDir()}}
	if out, _ := Apply(nopLog(), groupInput(t), "", m, nil, nil, true); out.Result != "changed" {
		t.Fatalf("首轮应 changed: %+v", out)
	}
	out, err := Apply(nopLog(), groupInput(t), "", m, nil, nil, true)
	if err != nil || out.Result != "noop" {
		t.Fatalf("重放应 noop: err=%v %+v", err, out)
	}
}

func TestDisappearedProjectCleaned(t *testing.T) {
	r := t.TempDir()
	m := map[string][]string{"pay": {r}, "web": {t.TempDir()}}
	Apply(nopLog(), groupInput(t), "", m, nil, nil, true)
	// 新载荷只剩 web：pay 消失 → 清理其文件夹
	files := []hubapi.ConfigFile{{Scope: "web", Path: ".claude/rules/leycode/w.md", Content: "w\n"}}
	cp := []canon.Project{{Slug: "web", Name: "Web"}}
	in := RegionInput{Region: "group", ProfileID: 11, RevisionID: 58,
		Checksum: canon.GroupChecksum(toCanonFiles(files), cp),
		Files:    files, Projects: []hubapi.ConfigProject{{Slug: "web", Name: "Web", Enabled: true}}}
	out, err := Apply(nopLog(), in, "", m, []string{"pay", "web"}, m, true)
	if err != nil || out.Result != "changed" {
		t.Fatalf("err=%v %+v", err, out)
	}
	if _, serr := os.Stat(filepath.Join(r, ".claude/leycode-manifest.json")); !os.IsNotExist(serr) {
		t.Fatal("消失项目的受管集应被清理")
	}
}
