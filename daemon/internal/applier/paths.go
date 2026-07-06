// Package applier 实现 apply 流水（spec §7.3 / 块四 §6.3-§6.4）。
// paths.go：D8 allowlist 与 realpath 围栏——即便服务端校验被绕过，
// 保留文件（settings.local.json / CLAUDE.md / manifest / *.bak）也写不进来。
package applier

import (
	"fmt"
	"path/filepath"
	"strings"
)

var pathExact = []string{".claude/settings.json"}

var pathPrefixes = []string{
	".claude/skills/",
	".claude/agents/",
	".claude/commands/",
	".claude/hooks/",
	".claude/rules/leycode/",
}

func isSafeRelPath(p string) bool {
	if p == "" || len(p) > 512 {
		return false
	}
	if strings.HasPrefix(p, "/") || strings.Contains(p, "\\") {
		return false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

// ValidateRelPath 与 hub packages/shared/src/profilePaths.ts 的 validateProfilePath 同规则。
func ValidateRelPath(p string) error {
	if !isSafeRelPath(p) {
		return fmt.Errorf("路径 %q 非规范相对路径", p)
	}
	allowed := false
	for _, e := range pathExact {
		if p == e {
			allowed = true
		}
	}
	for _, pre := range pathPrefixes {
		if strings.HasPrefix(p, pre) {
			allowed = true
		}
	}
	if !allowed {
		return fmt.Errorf("路径 %q 不在管理面 allowlist 内", p)
	}
	base := p[strings.LastIndex(p, "/")+1:]
	if strings.HasSuffix(base, ".bak") {
		return fmt.Errorf("文件名 %q 以 .bak 结尾（与备份机制冲突）", base)
	}
	if base == "leycode-manifest.json" {
		return fmt.Errorf("leycode-manifest.json 为受管清单保留名")
	}
	return nil
}

// EnsureInside 断言 target 落在 root 内：对 target 已存在的最深祖先做
// EvalSymlinks，其真实路径必须仍以 root 的真实路径为前缀。
func EnsureInside(root, target string) error {
	rootReal, err := filepath.EvalSymlinks(root)
	if err != nil {
		return fmt.Errorf("作用域根不可解析: %w", err)
	}
	clean := filepath.Clean(target)
	// 找已存在的最深祖先
	anc := clean
	for {
		if _, err := filepath.EvalSymlinks(anc); err == nil {
			break
		}
		parent := filepath.Dir(anc)
		if parent == anc {
			return fmt.Errorf("目标 %q 无可解析祖先", target)
		}
		anc = parent
	}
	ancReal, err := filepath.EvalSymlinks(anc)
	if err != nil {
		return fmt.Errorf("祖先解析失败: %w", err)
	}
	// 祖先真实路径 + 剩余段 必须在 root 真实路径内
	rest := strings.TrimPrefix(clean, anc)
	full := filepath.Clean(ancReal + rest)
	if full != rootReal && !strings.HasPrefix(full, rootReal+string(filepath.Separator)) {
		return fmt.Errorf("目标 %q 逃出作用域根 %q", target, root)
	}
	return nil
}
