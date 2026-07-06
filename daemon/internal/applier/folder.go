package applier

import (
	"bytes"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
)

// swap 目录：Leycode 独占命名空间，整目录替换（spec §6.3 manifest 机制）
var swapDirs = []string{".claude/skills", ".claude/rules/leycode"}

type PlannedFile struct {
	RelPath string
	Content []byte
	Mode    os.FileMode
}

type RestoreOutcome struct {
	OK     bool
	Detail string
}

type folderResult struct {
	Changed bool
	Err     error
	Restore *RestoreOutcome
}

type opKind int

const (
	opWrite   opKind = iota // path 被写入；backup != "" 表示旧内容在 backup
	opDelete                // path 被 rename 到 backup
	opDirSwap               // path（目录）被 rename 到 backup（backup=="" 表示原不存在）
)

type journalOp struct {
	kind   opKind
	path   string
	backup string
}

func writeFileAtomic(target string, content []byte, mode os.FileMode) error {
	tmp := target + ".leycode-tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(content); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil { // umask 无关，显式定权限位
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, target)
}

func underDir(rel, dir string) bool { return strings.HasPrefix(rel, dir+"/") }

func underAnySwap(rel string) (string, bool) {
	for _, d := range swapDirs {
		if underDir(rel, d) {
			return d, true
		}
	}
	return "", false
}

// applyFolder 对单个作用域文件夹执行完整 apply 流水（行为规格见任务头）。
func applyFolder(log *slog.Logger, root string, man Manifest, files []PlannedFile, rollback bool) folderResult {
	if fi, err := os.Stat(root); err != nil || !fi.IsDir() {
		return folderResult{Err: fmt.Errorf("目标文件夹不可用 %s: %v", root, err)}
	}
	oldMan := readManifest(root)
	var journal []journalOp
	changed := false

	fail := func(err error) folderResult {
		log.Error("apply 文件夹失败", "root", root, "err", err.Error(), "rollback", rollback)
		if !rollback {
			return folderResult{Err: err}
		}
		ro := RestoreOutcome{OK: true, Detail: fmt.Sprintf("还原 %d 项操作", len(journal))}
		for i := len(journal) - 1; i >= 0; i-- {
			op := journal[i]
			var rerr error
			switch op.kind {
			case opWrite:
				os.Remove(op.path)
				if op.backup != "" {
					rerr = os.Rename(op.backup, op.path)
				}
			case opDelete:
				rerr = os.Rename(op.backup, op.path)
			case opDirSwap:
				os.RemoveAll(op.path)
				if op.backup != "" {
					rerr = os.Rename(op.backup, op.path)
				}
			}
			if rerr != nil {
				ro.OK = false
				ro.Detail = fmt.Sprintf("还原失败 %s: %v", op.path, rerr)
				log.Error("回滚操作失败", "path", op.path, "err", rerr.Error())
			}
		}
		return folderResult{Err: err, Restore: &ro}
	}

	// 0. 校验全部路径
	newSet := map[string]bool{}
	for _, f := range files {
		if err := ValidateRelPath(f.RelPath); err != nil {
			return folderResult{Err: fmt.Errorf("载荷路径被拒: %w", err)}
		}
		newSet[f.RelPath] = true
	}

	// 1. swap 目录整目录替换（含 changed 预判：新旧文件集是否一致）
	swapped := map[string]string{} // dir → 旧目录 .bak 位置（"" = 原不存在）
	for _, d := range swapDirs {
		hasNew := false
		for _, f := range files {
			if underDir(f.RelPath, d) {
				hasNew = true
				break
			}
		}
		hadOld := false
		if oldMan != nil {
			for _, rel := range oldMan.Files {
				if underDir(rel, d) {
					hadOld = true
					break
				}
			}
		}
		if !hasNew && !hadOld {
			continue // 从未管理过该目录 → 不触碰（偏离说明 #5）
		}
		abs := filepath.Join(root, filepath.FromSlash(d))
		if err := EnsureInside(root, abs); err != nil {
			return fail(err)
		}
		if fi, err := os.Stat(abs); err == nil && fi.IsDir() {
			bak := abs + ".bak"
			os.RemoveAll(bak)
			if err := os.Rename(abs, bak); err != nil {
				return fail(fmt.Errorf("swap %s: %w", d, err))
			}
			journal = append(journal, journalOp{opDirSwap, abs, bak})
			swapped[d] = bak
		} else {
			journal = append(journal, journalOp{opDirSwap, abs, ""})
			swapped[d] = ""
		}
	}

	// 2. 写入全部文件
	for _, f := range files {
		target := filepath.Join(root, filepath.FromSlash(f.RelPath))
		if err := EnsureInside(root, target); err != nil {
			return fail(err)
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return fail(fmt.Errorf("建目录 %s: %w", filepath.Dir(target), err))
		}
		var old []byte
		hadOld := false
		if d, in := underAnySwap(f.RelPath); in {
			// 旧内容在 swap 出去的 .bak 树里
			if bak := swapped[d]; bak != "" {
				rel := strings.TrimPrefix(f.RelPath, d+"/")
				if b, err := os.ReadFile(filepath.Join(bak, filepath.FromSlash(rel))); err == nil {
					old, hadOld = b, true
				}
			}
			journal = append(journal, journalOp{opWrite, target, ""})
		} else {
			if b, err := os.ReadFile(target); err == nil {
				old, hadOld = b, true
				bak := target + ".bak"
				os.Remove(bak)
				if err := os.Rename(target, bak); err != nil {
					return fail(fmt.Errorf("备份 %s: %w", f.RelPath, err))
				}
				journal = append(journal, journalOp{opWrite, target, bak})
			} else {
				journal = append(journal, journalOp{opWrite, target, ""})
			}
		}
		if err := writeFileAtomic(target, f.Content, f.Mode); err != nil {
			return fail(fmt.Errorf("写入 %s: %w", f.RelPath, err))
		}
		got, err := os.ReadFile(target)
		if err != nil || !bytes.Equal(got, f.Content) {
			return fail(fmt.Errorf("写盘后校验不一致 %s", f.RelPath))
		}
		if !hadOld || !bytes.Equal(old, f.Content) {
			changed = true
		}
		log.Debug("已写入", "root", root, "path", f.RelPath, "bytes", len(f.Content), "mode", f.Mode.String())
	}

	// 3. manifest 差集删除（swap 目录内的已随 swap 处理）
	if oldMan != nil {
		for _, rel := range oldMan.Files {
			if newSet[rel] {
				continue
			}
			if _, in := underAnySwap(rel); in {
				if !newSet[rel] {
					changed = true // 旧 swap 文件本轮消失
				}
				continue
			}
			target := filepath.Join(root, filepath.FromSlash(rel))
			if err := EnsureInside(root, target); err != nil {
				log.Warn("差集删除路径异常，跳过", "path", rel, "err", err.Error())
				continue
			}
			if _, err := os.Stat(target); err != nil {
				continue // 已不存在
			}
			bak := target + ".bak"
			os.Remove(bak)
			if err := os.Rename(target, bak); err != nil {
				return fail(fmt.Errorf("差集删除 %s: %w", rel, err))
			}
			journal = append(journal, journalOp{opDelete, target, bak})
			changed = true
			log.Info("差集删除受管文件", "root", root, "path", rel)
		}
	}

	// 4. 写 manifest（不计入 changed）
	rels := make([]string, 0, len(files))
	for _, f := range files {
		rels = append(rels, f.RelPath)
	}
	man.Files = rels
	if err := writeManifest(root, man); err != nil {
		return fail(fmt.Errorf("写 manifest: %w", err))
	}
	return folderResult{Changed: changed}
}

// cleanFolder 项目从载荷消失时按 manifest 清空受管集（spec §6.3「项目消失的清理」）。
func cleanFolder(log *slog.Logger, root string) error {
	m := readManifest(root)
	if m == nil {
		return nil
	}
	for _, rel := range m.Files {
		if _, in := underAnySwap(rel); in {
			continue // 随目录处理
		}
		target := filepath.Join(root, filepath.FromSlash(rel))
		if err := EnsureInside(root, target); err != nil {
			log.Warn("清理路径异常，跳过", "path", rel, "err", err.Error())
			continue
		}
		if _, err := os.Stat(target); err != nil {
			continue
		}
		bak := target + ".bak"
		os.Remove(bak)
		if err := os.Rename(target, bak); err != nil {
			return fmt.Errorf("清理 %s: %w", rel, err)
		}
	}
	for _, d := range swapDirs {
		managed := false
		for _, rel := range m.Files {
			if underDir(rel, d) {
				managed = true
				break
			}
		}
		if !managed {
			continue
		}
		abs := filepath.Join(root, filepath.FromSlash(d))
		if fi, err := os.Stat(abs); err == nil && fi.IsDir() {
			bak := abs + ".bak"
			os.RemoveAll(bak)
			if err := os.Rename(abs, bak); err != nil {
				return fmt.Errorf("清理目录 %s: %w", d, err)
			}
		}
	}
	if err := os.Remove(manifestPath(root)); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("移除 manifest: %w", err)
	}
	log.Info("已清理受管文件集", "root", root, "files", len(m.Files))
	return nil
}
