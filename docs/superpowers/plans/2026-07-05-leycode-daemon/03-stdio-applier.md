# Leycode Daemon（Go · WSL 侧）Plan · Part 3/5 — Task D5–D7（stdio/路径安全/文件夹流水）

> 本文件是该实现计划的一部分。全局约束、契约附录与任务索引见 [00-overview.md](00-overview.md)——执行任何任务前先读它。任务按编号顺序执行。

### Task D5: stdio 包（JSON-lines 服务）

**Files:**
- Create: `daemon/internal/stdio/stdio.go`
- Test: `daemon/internal/stdio/stdio_test.go`

**Interfaces:**
- Produces:
  - `stdio.Error{Code, Message string}`
  - `stdio.Handler = func(cmd string, raw json.RawMessage) (any, *Error)`（raw 是整行 JSON，含 id/cmd 与平铺 args）
  - `stdio.New(in io.Reader, out io.Writer, h Handler, log *slog.Logger) *Server`
  - `(*Server) Run() error`（阻塞至 stdin EOF；每请求一个 goroutine）
  - `(*Server) Emit(event string, payload map[string]any)`（线程安全事件下推）
- Consumes: 无内部包。Task D10 提供 Handler 实现。

- [ ] **Step 1: 写失败测试**

`daemon/internal/stdio/stdio_test.go`：

```go
package stdio

import (
	"bufio"
	"encoding/json"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"
)

func nopLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func run(t *testing.T, input string, h Handler) []map[string]any {
	t.Helper()
	var mu sync.Mutex
	var out strings.Builder
	srv := New(strings.NewReader(input), lockedWriter{&mu, &out}, h, nopLog())
	if err := srv.Run(); err != nil {
		t.Fatal(err)
	}
	// 等在飞的请求 goroutine 写完
	time.Sleep(50 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	var lines []map[string]any
	sc := bufio.NewScanner(strings.NewReader(out.String()))
	for sc.Scan() {
		var m map[string]any
		if err := json.Unmarshal(sc.Bytes(), &m); err != nil {
			t.Fatalf("输出行非 JSON: %q", sc.Text())
		}
		lines = append(lines, m)
	}
	return lines
}

type lockedWriter struct {
	mu *sync.Mutex
	w  io.Writer
}

func (l lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

func TestRequestResponse(t *testing.T) {
	h := func(cmd string, raw json.RawMessage) (any, *Error) {
		if cmd == "status" {
			return map[string]any{"loggedIn": false}, nil
		}
		return nil, &Error{Code: "UNKNOWN_CMD", Message: "未知命令 " + cmd}
	}
	lines := run(t, `{"id":1,"cmd":"status"}`+"\n"+`{"id":2,"cmd":"nope"}`+"\n", h)
	if len(lines) != 2 {
		t.Fatalf("应有 2 行响应, got %d", len(lines))
	}
	byID := map[float64]map[string]any{}
	for _, l := range lines {
		byID[l["id"].(float64)] = l
	}
	if byID[1]["ok"] != true || byID[1]["data"].(map[string]any)["loggedIn"] != false {
		t.Fatalf("id=1 响应错误: %v", byID[1])
	}
	if byID[2]["ok"] != false || byID[2]["error"].(map[string]any)["code"] != "UNKNOWN_CMD" {
		t.Fatalf("id=2 应为错误响应: %v", byID[2])
	}
}

func TestArgsReachHandler(t *testing.T) {
	var got string
	h := func(cmd string, raw json.RawMessage) (any, *Error) {
		var a struct {
			ProfileID int64 `json:"profileId"`
		}
		json.Unmarshal(raw, &a)
		got = cmd
		if a.ProfileID != 11 {
			return nil, &Error{Code: "BAD", Message: "args 未透传"}
		}
		return map[string]any{}, nil
	}
	lines := run(t, `{"id":1,"cmd":"enable_binding","profileId":11}`+"\n", h)
	if got != "enable_binding" || lines[0]["ok"] != true {
		t.Fatalf("args 平铺解析失败: %v", lines)
	}
}

func TestMalformedLineSkipped(t *testing.T) {
	h := func(cmd string, raw json.RawMessage) (any, *Error) { return map[string]any{}, nil }
	lines := run(t, "not-json\n"+`{"id":5,"cmd":"status"}`+"\n", h)
	if len(lines) != 1 || lines[0]["id"].(float64) != 5 {
		t.Fatalf("坏行应跳过且不中断服务: %v", lines)
	}
}

func TestEmit(t *testing.T) {
	var mu sync.Mutex
	var out strings.Builder
	srv := New(strings.NewReader(""), lockedWriter{&mu, &out}, nil, nopLog())
	srv.Emit("config_available", map[string]any{"x": 1})
	mu.Lock()
	s := out.String()
	mu.Unlock()
	var m map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(s)), &m); err != nil || m["event"] != "config_available" || m["x"] != float64(1) {
		t.Fatalf("事件格式错误: %q", s)
	}
}
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd daemon && go test ./internal/stdio/`
Expected: FAIL（包不存在）

- [ ] **Step 3: 实现**

`daemon/internal/stdio/stdio.go`：

```go
// Package stdio 实现 main↔daemon 的 JSON-lines 协议（设计 §8.2）。
// stdout 专用于协议输出——除本包外任何代码禁止写 stdout（日志走文件/stderr）。
package stdio

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"sync"
)

type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type Handler func(cmd string, raw json.RawMessage) (any, *Error)

type Server struct {
	in     io.Reader
	out    io.Writer
	mu     sync.Mutex // 串行化输出行
	handle Handler
	log    *slog.Logger
	wg     sync.WaitGroup
}

func New(in io.Reader, out io.Writer, h Handler, log *slog.Logger) *Server {
	return &Server{in: in, out: out, handle: h, log: log}
}

func (s *Server) writeLine(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		s.log.Error("协议输出序列化失败", "err", err.Error())
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.out.Write(append(b, '\n'))
}

// Emit 下推事件：{event, ...payload}。
func (s *Server) Emit(event string, payload map[string]any) {
	m := map[string]any{"event": event}
	for k, v := range payload {
		m[k] = v
	}
	s.writeLine(m)
}

type envelope struct {
	ID  *int64 `json:"id"`
	Cmd string `json:"cmd"`
}

type response struct {
	ID    int64  `json:"id"`
	OK    bool   `json:"ok"`
	Data  any    `json:"data,omitempty"`
	Error *Error `json:"error,omitempty"`
}

// Run 读取请求直至 EOF（托盘退出关 stdin → 优雅收尾）。
func (s *Server) Run() error {
	sc := bufio.NewScanner(s.in)
	sc.Buffer(make([]byte, 0, 64*1024), 8<<20)
	for sc.Scan() {
		line := append([]byte(nil), sc.Bytes()...)
		var env envelope
		if err := json.Unmarshal(line, &env); err != nil || env.ID == nil || env.Cmd == "" {
			s.log.Warn("忽略非法协议行", "line", string(truncate(line, 200)))
			continue
		}
		id, cmd := *env.ID, env.Cmd
		s.log.Debug("收到命令", "id", id, "cmd", cmd)
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			defer func() {
				if r := recover(); r != nil {
					s.log.Error("命令处理 panic", "cmd", cmd, "panic", fmt.Sprint(r))
					s.writeLine(response{ID: id, OK: false, Error: &Error{Code: "PANIC", Message: fmt.Sprint(r)}})
				}
			}()
			data, herr := s.handle(cmd, line)
			if herr != nil {
				s.log.Warn("命令返回错误", "cmd", cmd, "code", herr.Code, "message", herr.Message)
				s.writeLine(response{ID: id, OK: false, Error: herr})
				return
			}
			s.writeLine(response{ID: id, OK: true, Data: data})
		}()
	}
	s.wg.Wait()
	s.log.Info("stdin EOF，stdio 服务退出")
	return sc.Err()
}

func truncate(b []byte, n int) []byte {
	if len(b) <= n {
		return b
	}
	return b[:n]
}
```

- [ ] **Step 4: 跑测试通过**

Run: `cd daemon && go test ./internal/stdio/`
Expected: PASS（4 个用例）

- [ ] **Step 5: Commit**

```bash
git add daemon/internal/stdio/
git commit -m "feat(daemon): stdio JSON-lines 服务（并发请求、事件下推、EOF 优雅退出）"
```

---

### Task D6: applier · 路径安全（allowlist + realpath 围栏）

**Files:**
- Create: `daemon/internal/applier/paths.go`
- Test: `daemon/internal/applier/paths_test.go`

**Interfaces:**
- Produces:
  - `applier.ValidateRelPath(p string) error`（镜像 hub `validateProfilePath`：安全相对路径 + allowlist + 拒 `*.bak` / `leycode-manifest.json`）
  - `applier.EnsureInside(root, target string) error`（realpath 围栏：解析已存在的最深祖先，断言仍在 root 内）
- Consumes: 无。Task D7/D8 消费。

- [ ] **Step 1: 写失败测试**

`daemon/internal/applier/paths_test.go`：

```go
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd daemon && go test ./internal/applier/`
Expected: FAIL（包不存在）

- [ ] **Step 3: 实现**

`daemon/internal/applier/paths.go`：

```go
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
```

- [ ] **Step 4: 跑测试通过**

Run: `cd daemon && go test ./internal/applier/`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add daemon/internal/applier/
git commit -m "feat(daemon): apply 路径安全（D8 allowlist 镜像 + realpath 围栏）"
```

---

### Task D7: applier · 单文件夹流水（备份/原子写/权限位/manifest 差集/回滚）

**Files:**
- Create: `daemon/internal/applier/manifest.go`
- Create: `daemon/internal/applier/folder.go`
- Test: `daemon/internal/applier/folder_test.go`

**Interfaces:**
- Produces:
  - `applier.Manifest{Region string; ProfileID int64; Checksum string; Files []string}`（json tag：`region/profileId/checksum/files`）
  - `applier.PlannedFile{RelPath string; Content []byte; Mode os.FileMode}`（内容已完成占位符替换、Mode 已定）
  - `applier.applyFolder(log, root string, man Manifest, files []PlannedFile, rollback bool) folderResult`；`folderResult{Changed bool; Err error; Restore *RestoreOutcome}`；`RestoreOutcome{OK bool; Detail string}`
  - `applier.cleanFolder(log, root string) error`（项目消失清理：按 manifest 删全部受管文件 + swap 目录 + manifest 自身）
- Consumes: Task D6 的 `ValidateRelPath` / `EnsureInside`。

**行为规格（写进实现，测试逐条覆盖）**：
1. root 必须已存在且为目录，否则整文件夹失败。
2. `.claude/skills/`、`.claude/rules/leycode/` 整目录替换：仅当「本轮有该目录文件」或「旧 manifest 记录过该目录文件」才替换（偏离说明 #5）；替换 = 删旧 `.bak` → rename 现目录为 `.bak` → 新文件随写入落位。
3. 每文件：backup（rename 为 `<path>.bak`，覆盖旧 .bak；swap 目录内的文件不再单独备份）→ 临时文件写入 + fsync → chmod → 原子 rename → 读回校验字节一致。
4. 差集删除：旧 manifest 有、本轮无的路径 → rename 为 `.bak`（swap 目录内的已随 swap 处理）；删除前同样过 `EnsureInside`。
5. 新 manifest 写 `<root>/.claude/leycode-manifest.json`（0644）；manifest 自身变更不计入 changed。
6. changed 判定：任一文件新旧内容不同 / 新文件 / 发生删除 / swap 目录新旧文件集不同 → changed；否则 noop（Changed=false）。
7. 任一步失败：rollback=true 时按操作日志逆序还原（写入→删掉或从 .bak 还原；删除→从 .bak 还原；swap→删新树、还原 .bak），返回 RestoreOutcome；rollback=false 时保留现场、Restore=nil。
8. 用户文件（不在 manifest、不在 swap 目录）永不触碰。

- [ ] **Step 1: 写失败测试**

`daemon/internal/applier/folder_test.go`：

```go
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd daemon && go test ./internal/applier/ -run "TestFresh|TestIdempotent|TestUpdate|TestManifest|TestUser|TestSkills|TestRollback|TestNoRollback|TestClean"`
Expected: FAIL（函数未定义）

- [ ] **Step 3: 实现 manifest.go**

```go
package applier

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
)

const manifestName = "leycode-manifest.json"

// Manifest 是每个 scope 文件夹 .claude/ 内的受管清单（daemon 本地文件，不进 checksum）。
type Manifest struct {
	Region    string   `json:"region"`
	ProfileID int64    `json:"profileId,omitempty"`
	Checksum  string   `json:"checksum"`
	Files     []string `json:"files"`
}

func manifestPath(root string) string {
	return filepath.Join(root, ".claude", manifestName)
}

func readManifest(root string) *Manifest {
	b, err := os.ReadFile(manifestPath(root))
	if err != nil {
		return nil
	}
	var m Manifest
	if json.Unmarshal(b, &m) != nil {
		return nil
	}
	return &m
}

func writeManifest(root string, m Manifest) error {
	sort.Strings(m.Files)
	b, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(root, ".claude"), 0o755); err != nil {
		return err
	}
	return writeFileAtomic(manifestPath(root), append(b, '\n'), 0o644)
}
```

- [ ] **Step 4: 实现 folder.go**

```go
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
	opWrite opKind = iota // path 被写入；backup != "" 表示旧内容在 backup
	opDelete              // path 被 rename 到 backup
	opDirSwap             // path（目录）被 rename 到 backup（backup=="" 表示原不存在）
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
```

- [ ] **Step 5: 跑测试通过**

Run: `cd daemon && go test ./internal/applier/`
Expected: PASS（paths + folder 全部用例）

- [ ] **Step 6: Commit**

```bash
git add daemon/internal/applier/
git commit -m "feat(daemon): 单文件夹 apply 流水（备份/原子写/权限位/manifest 差集/整目录替换/回滚）"
```
