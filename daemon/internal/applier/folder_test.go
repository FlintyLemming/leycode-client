package applier

import (
	"bytes"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
)

func nopLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func pf(rel, content string, mode os.FileMode) PlannedFile {
	return PlannedFile{RelPath: rel, Content: []byte(content), Mode: mode}
}

func man(files ...string) Manifest {
	return Manifest{Region: "group", ProfileID: 11, Checksum: "ck1", Files: files}
}

func read(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("读 %s: %v", p, err)
	}
	return string(b)
}

func TestFreshApplyWritesFilesPermsManifest(t *testing.T) {
	root := t.TempDir()
	res := applyFolder(nopLog(), root, man(".claude/settings.json", ".claude/hooks/x.sh"),
		[]PlannedFile{
			pf(".claude/settings.json", `{"a":1}`, 0o600),
			pf(".claude/hooks/x.sh", "#!/bin/sh\n", 0o700),
		}, true)
	if res.Err != nil || !res.Changed {
		t.Fatalf("首次写入应 changed: %+v", res)
	}
	if read(t, filepath.Join(root, ".claude/settings.json")) != `{"a":1}` {
		t.Fatal("settings 内容错误")
	}
	fi, _ := os.Stat(filepath.Join(root, ".claude/settings.json"))
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("settings 权限应 0600, got %v", fi.Mode().Perm())
	}
	fi, _ = os.Stat(filepath.Join(root, ".claude/hooks/x.sh"))
	if fi.Mode().Perm() != 0o700 {
		t.Fatalf("可执行权限应 0700, got %v", fi.Mode().Perm())
	}
	m := read(t, filepath.Join(root, ".claude/leycode-manifest.json"))
	if !bytes.Contains([]byte(m), []byte(`"checksum": "ck1"`)) {
		t.Fatalf("manifest 内容错误: %s", m)
	}
}

func TestIdempotentSecondApplyIsNoop(t *testing.T) {
	root := t.TempDir()
	files := []PlannedFile{pf(".claude/settings.json", `{"a":1}`, 0o644)}
	applyFolder(nopLog(), root, man(".claude/settings.json"), files, true)
	res := applyFolder(nopLog(), root, man(".claude/settings.json"), files, true)
	if res.Err != nil || res.Changed {
		t.Fatalf("内容等同应 noop: %+v", res)
	}
}

func TestUpdateBacksUpOld(t *testing.T) {
	root := t.TempDir()
	applyFolder(nopLog(), root, man(".claude/settings.json"), []PlannedFile{pf(".claude/settings.json", "old", 0o644)}, true)
	res := applyFolder(nopLog(), root, man(".claude/settings.json"), []PlannedFile{pf(".claude/settings.json", "new", 0o644)}, true)
	if res.Err != nil || !res.Changed {
		t.Fatalf("%+v", res)
	}
	if read(t, filepath.Join(root, ".claude/settings.json.bak")) != "old" {
		t.Fatal(".bak 应保存旧内容")
	}
}

func TestManifestDiffDeletion(t *testing.T) {
	root := t.TempDir()
	applyFolder(nopLog(), root, man(".claude/settings.json", ".claude/agents/a.md"),
		[]PlannedFile{pf(".claude/settings.json", "{}", 0o644), pf(".claude/agents/a.md", "A", 0o644)}, true)
	res := applyFolder(nopLog(), root, man(".claude/settings.json"),
		[]PlannedFile{pf(".claude/settings.json", "{}", 0o644)}, true)
	if res.Err != nil || !res.Changed {
		t.Fatalf("发生删除应 changed: %+v", res)
	}
	if _, err := os.Stat(filepath.Join(root, ".claude/agents/a.md")); !os.IsNotExist(err) {
		t.Fatal("manifest 差集文件应被删除")
	}
	if read(t, filepath.Join(root, ".claude/agents/a.md.bak")) != "A" {
		t.Fatal("删除应留 .bak")
	}
}

func TestUserFilesUntouched(t *testing.T) {
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, ".claude/agents"), 0o755)
	os.WriteFile(filepath.Join(root, ".claude/settings.local.json"), []byte("mine"), 0o644)
	os.WriteFile(filepath.Join(root, ".claude/agents/personal.md"), []byte("me"), 0o644)
	os.WriteFile(filepath.Join(root, "CLAUDE.md"), []byte("memory"), 0o644)
	applyFolder(nopLog(), root, man(".claude/settings.json"), []PlannedFile{pf(".claude/settings.json", "{}", 0o644)}, true)
	res := applyFolder(nopLog(), root, man(".claude/settings.json"), []PlannedFile{pf(".claude/settings.json", "{}", 0o644)}, true)
	if res.Err != nil {
		t.Fatal(res.Err)
	}
	for _, p := range []string{".claude/settings.local.json", ".claude/agents/personal.md", "CLAUDE.md"} {
		if _, err := os.Stat(filepath.Join(root, p)); err != nil {
			t.Fatalf("用户文件 %s 不得被触碰: %v", p, err)
		}
	}
}

func TestSkillsDirSwapRemovesStray(t *testing.T) {
	root := t.TempDir()
	applyFolder(nopLog(), root, man(".claude/skills/a.md"), []PlannedFile{pf(".claude/skills/a.md", "v1", 0o644)}, true)
	// 用户手放的文件也会随整目录替换消失（Leycode 独占命名空间）
	os.WriteFile(filepath.Join(root, ".claude/skills/stray.md"), []byte("stray"), 0o644)
	res := applyFolder(nopLog(), root, man(".claude/skills/a.md"), []PlannedFile{pf(".claude/skills/a.md", "v2", 0o644)}, true)
	if res.Err != nil || !res.Changed {
		t.Fatalf("%+v", res)
	}
	if _, err := os.Stat(filepath.Join(root, ".claude/skills/stray.md")); !os.IsNotExist(err) {
		t.Fatal("skills 整目录替换应移除目录内旧文件")
	}
	if _, err := os.Stat(filepath.Join(root, ".claude/skills.bak/stray.md")); err != nil {
		t.Fatal("旧 skills 目录应整体留 .bak")
	}
}

func TestSkillsDirUntouchedWhenNeverManaged(t *testing.T) {
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, ".claude/skills"), 0o755)
	os.WriteFile(filepath.Join(root, ".claude/skills/personal.md"), []byte("mine"), 0o644)
	res := applyFolder(nopLog(), root, man(".claude/settings.json"), []PlannedFile{pf(".claude/settings.json", "{}", 0o644)}, true)
	if res.Err != nil {
		t.Fatal(res.Err)
	}
	if _, err := os.Stat(filepath.Join(root, ".claude/skills/personal.md")); err != nil {
		t.Fatal("Leycode 从未管理 skills 时不得触碰用户 skills")
	}
}

func TestRollbackRestoresOnFailure(t *testing.T) {
	root := t.TempDir()
	applyFolder(nopLog(), root, man(".claude/settings.json"), []PlannedFile{pf(".claude/settings.json", "old", 0o644)}, true)
	// 让第二个文件写入失败：其父路径被一个同名普通文件占住
	os.MkdirAll(filepath.Join(root, ".claude/agents"), 0o755)
	os.WriteFile(filepath.Join(root, ".claude/agents/dir.md"), []byte("f"), 0o644)
	res := applyFolder(nopLog(), root, man(".claude/settings.json", ".claude/agents/dir.md/deep.md"),
		[]PlannedFile{
			pf(".claude/settings.json", "new", 0o644),
			pf(".claude/agents/dir.md/deep.md", "x", 0o644), // dir.md 是文件 → MkdirAll 失败
		}, true)
	if res.Err == nil {
		t.Fatal("应失败")
	}
	if res.Restore == nil || !res.Restore.OK {
		t.Fatalf("rollback=true 应回滚成功: %+v", res.Restore)
	}
	if read(t, filepath.Join(root, ".claude/settings.json")) != "old" {
		t.Fatal("失败后应还原旧内容")
	}
}

func TestNoRollbackKeepsPartialState(t *testing.T) {
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, ".claude/agents"), 0o755)
	os.WriteFile(filepath.Join(root, ".claude/agents/dir.md"), []byte("f"), 0o644)
	res := applyFolder(nopLog(), root, man(".claude/settings.json", ".claude/agents/dir.md/deep.md"),
		[]PlannedFile{
			pf(".claude/settings.json", "new", 0o644),
			pf(".claude/agents/dir.md/deep.md", "x", 0o644),
		}, false)
	if res.Err == nil || res.Restore != nil {
		t.Fatalf("rollback=false 应保留现场且无 restore: %+v", res)
	}
	if read(t, filepath.Join(root, ".claude/settings.json")) != "new" {
		t.Fatal("失败现场应保留已写入文件")
	}
}

func TestCleanFolderRemovesManagedSet(t *testing.T) {
	root := t.TempDir()
	applyFolder(nopLog(), root, man(".claude/settings.json", ".claude/skills/a.md"),
		[]PlannedFile{pf(".claude/settings.json", "{}", 0o644), pf(".claude/skills/a.md", "s", 0o644)}, true)
	os.WriteFile(filepath.Join(root, ".claude/settings.local.json"), []byte("mine"), 0o644)
	if err := cleanFolder(nopLog(), root); err != nil {
		t.Fatal(err)
	}
	for _, gone := range []string{".claude/settings.json", ".claude/skills", ".claude/leycode-manifest.json"} {
		if _, err := os.Stat(filepath.Join(root, gone)); !os.IsNotExist(err) {
			t.Fatalf("%s 应被清理", gone)
		}
	}
	if _, err := os.Stat(filepath.Join(root, ".claude/settings.local.json")); err != nil {
		t.Fatal("用户文件应保留")
	}
}
