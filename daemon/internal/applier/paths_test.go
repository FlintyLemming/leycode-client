package applier

import (
	"os"
	"path/filepath"
	"testing"
)

func TestValidateRelPath(t *testing.T) {
	ok := []string{
		".claude/settings.json",
		".claude/skills/a/b.md",
		".claude/agents/reviewer.md",
		".claude/commands/x.md",
		".claude/hooks/pre.sh",
		".claude/rules/leycode/style.md",
	}
	bad := []string{
		"",
		"/etc/passwd",
		".claude/../evil",
		".claude\\settings.json",
		".claude/settings.json/",
		"CLAUDE.md",
		".claude/CLAUDE.md",
		".claude/settings.local.json",
		".claude/rules/mine.md",
		".claude/skills/x.bak",
		".claude/skills/leycode-manifest.json",
		".claude/skills/./x.md",
	}
	for _, p := range ok {
		if err := ValidateRelPath(p); err != nil {
			t.Errorf("应放行 %q: %v", p, err)
		}
	}
	for _, p := range bad {
		if err := ValidateRelPath(p); err == nil {
			t.Errorf("应拒绝 %q", p)
		}
	}
}

func TestEnsureInside(t *testing.T) {
	root := t.TempDir()
	if err := EnsureInside(root, filepath.Join(root, ".claude/skills/new/a.md")); err != nil {
		t.Fatalf("root 内未创建路径应放行: %v", err)
	}
	if err := EnsureInside(root, "/etc/passwd"); err == nil {
		t.Fatal("root 外绝对路径应拒绝")
	}
	// 符号链接逃逸：root/.claude → root 外
	outside := t.TempDir()
	os.Symlink(outside, filepath.Join(root, ".claude"))
	if err := EnsureInside(root, filepath.Join(root, ".claude/settings.json")); err == nil {
		t.Fatal("经符号链接逃出 root 应拒绝")
	}
}
