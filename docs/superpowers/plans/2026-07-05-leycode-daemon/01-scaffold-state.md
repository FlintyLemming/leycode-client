# Leycode Daemon（Go · WSL 侧）Plan · Part 1/5 — Task D1–D2（骨架/日志/state）

> 本文件是该实现计划的一部分。全局约束、契约附录与任务索引见 [00-overview.md](00-overview.md)——执行任何任务前先读它。任务按编号顺序执行。

### Task D1: Go 模块骨架 + 版本旗标 + 滚动日志

**Files:**
- Create: `daemon/go.mod`
- Create: `daemon/cmd/leycode-daemon/main.go`
- Create: `daemon/internal/logging/logging.go`
- Test: `daemon/internal/logging/logging_test.go`

**Interfaces:**
- Produces: `logging.Open(dir string, level slog.Level) (*slog.Logger, func() error, error)`；`main.version` 变量（ldflags 注入，缺省 `"dev"`）；`leycode-daemon --version` 输出 `leycode-daemon <version>` 后退出 0。

- [ ] **Step 1: 初始化模块**

```bash
cd /Users/lobsterdoh/Projects/leycode-client && mkdir -p daemon/cmd/leycode-daemon daemon/internal/logging
cd daemon && go mod init leycode-daemon && go mod edit -go=1.22
```

- [ ] **Step 2: 写失败测试**

`daemon/internal/logging/logging_test.go`：

```go
package logging

import (
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestOpenWritesJSONLine(t *testing.T) {
	dir := t.TempDir()
	log, closeFn, err := Open(dir, slog.LevelInfo)
	if err != nil {
		t.Fatal(err)
	}
	log.Info("hello", "k", "v")
	if err := closeFn(); err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(dir, "daemon-"+time.Now().Format("2006-01-02")+".log")
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatalf("日志文件未创建: %v", err)
	}
	line := string(b)
	if !strings.Contains(line, `"msg":"hello"`) || !strings.Contains(line, `"k":"v"`) {
		t.Fatalf("非预期日志内容: %s", line)
	}
	fi, _ := os.Stat(name)
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("日志文件权限应为 0600, got %v", fi.Mode().Perm())
	}
}

func TestOpenPrunesOldLogs(t *testing.T) {
	dir := t.TempDir()
	stale := filepath.Join(dir, "daemon-2020-01-01.log")
	os.WriteFile(stale, []byte("old"), 0o600)
	fresh := filepath.Join(dir, "daemon-"+time.Now().AddDate(0, 0, -3).Format("2006-01-02")+".log")
	os.WriteFile(fresh, []byte("keep"), 0o600)
	_, closeFn, err := Open(dir, slog.LevelInfo)
	if err != nil {
		t.Fatal(err)
	}
	defer closeFn()
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatal("14 天前的日志应被清理")
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Fatal("14 天内的日志应保留")
	}
}
```

- [ ] **Step 3: 跑测试确认失败**

Run: `cd daemon && go test ./internal/logging/`
Expected: FAIL（`Open` 未定义，编译错误）

- [ ] **Step 4: 实现 logging**

`daemon/internal/logging/logging.go`：

```go
// Package logging 提供按日滚动的 JSON 文件日志。
// 排障约束：本产品无 Windows 测试环境，日志是唯一现场，故宁多勿少；
// 但任何 token 值不得入日志（调用侧负责，本包不做内容过滤）。
package logging

import (
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"time"
)

const keepDays = 14

// Open 在 dir 下打开当日日志文件（daemon-YYYY-MM-DD.log, 0600），
// 返回 logger 与关闭函数，并清理超过 keepDays 的旧日志。
func Open(dir string, level slog.Level) (*slog.Logger, func() error, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, nil, fmt.Errorf("创建日志目录: %w", err)
	}
	prune(dir)
	name := filepath.Join(dir, "daemon-"+time.Now().Format("2006-01-02")+".log")
	f, err := os.OpenFile(name, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, nil, fmt.Errorf("打开日志文件: %w", err)
	}
	h := slog.NewJSONHandler(f, &slog.HandlerOptions{Level: level})
	return slog.New(h), f.Close, nil
}

func prune(dir string) {
	cutoff := time.Now().AddDate(0, 0, -keepDays)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		var y, m, d int
		if _, err := fmt.Sscanf(e.Name(), "daemon-%d-%d-%d.log", &y, &m, &d); err != nil {
			continue
		}
		if time.Date(y, time.Month(m), d, 0, 0, 0, 0, time.Local).Before(cutoff) {
			os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}
```

- [ ] **Step 5: 跑测试通过**

Run: `cd daemon && go test ./internal/logging/`
Expected: PASS

- [ ] **Step 6: main.go（--version 与 --stdio 占位）**

`daemon/cmd/leycode-daemon/main.go`：

```go
package main

import (
	"flag"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"

	"leycode-daemon/internal/logging"
)

// version 由构建注入：-ldflags "-X main.version=x.y.z"
var version = "dev"

func leycodeDir() string {
	if d := os.Getenv("LEYCODE_DIR"); d != "" {
		return d
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".leycode"
	}
	return filepath.Join(home, ".leycode")
}

func main() {
	showVersion := flag.Bool("version", false, "打印版本后退出")
	stdio := flag.Bool("stdio", false, "以 stdio JSON-lines 模式运行（由托盘拉起）")
	logLevel := flag.String("log-level", "info", "日志级别: debug|info|warn|error")
	flag.Parse()

	if *showVersion {
		fmt.Printf("leycode-daemon %s\n", version)
		return
	}
	if !*stdio {
		fmt.Fprintln(os.Stderr, "用法: leycode-daemon --stdio（或 --version）")
		os.Exit(2)
	}

	var lvl slog.Level
	if err := lvl.UnmarshalText([]byte(*logLevel)); err != nil {
		lvl = slog.LevelInfo
	}
	log, closeLog, err := logging.Open(filepath.Join(leycodeDir(), "logs"), lvl)
	if err != nil {
		fmt.Fprintf(os.Stderr, "日志初始化失败: %v\n", err)
		os.Exit(1)
	}
	defer closeLog()
	log.Info("daemon 启动", "version", version, "pid", os.Getpid())
	// Task D10 在此接入 core + stdio server
	fmt.Fprintln(os.Stderr, "stdio 模式尚未接线（Task D10）")
	os.Exit(1)
}
```

- [ ] **Step 7: 编译与冒烟**

Run: `cd daemon && go build ./... && go run ./cmd/leycode-daemon --version`
Expected: 输出 `leycode-daemon dev`

- [ ] **Step 8: Commit**

```bash
cd /Users/lobsterdoh/Projects/leycode-client
git add daemon/
git commit -m "feat(daemon): Go 模块骨架、--version 与按日滚动 JSON 日志"
```

---

### Task D2: state 包（state.json 原子读写）

**Files:**
- Create: `daemon/internal/state/state.go`
- Test: `daemon/internal/state/state_test.go`

**Interfaces:**
- Produces:
  - 类型 `State / Account / Group / Binding / Project / RegionApplied / LastApply`（json tag snake_case，见附录 C）
  - `state.Open(dir string) (*Store, error)`（读 `<dir>/state.json`，不存在则空态）
  - `(*Store) Get() State`（深拷贝快照）
  - `(*Store) Update(fn func(*State)) error`（互斥 + 原子持久化 0600）
  - `state.PathKey(profileID int64, slug string) string` → `"<pid>:<slug>"`
- Consumes: 无（叶子包）。

- [ ] **Step 1: 写失败测试**

`daemon/internal/state/state_test.go`：

```go
package state

import (
	"os"
	"path/filepath"
	"testing"
)

func TestOpenEmptyDefaults(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	st := s.Get()
	if st.DeviceToken != "" || st.Bindings == nil || st.ProjectPaths == nil ||
		st.ProfileProjects == nil || st.PendingScopes == nil || st.LastApply.Groups == nil {
		t.Fatalf("空态应初始化所有 map/slice: %+v", st)
	}
}

func TestUpdatePersistsAtomically(t *testing.T) {
	dir := t.TempDir()
	s, _ := Open(dir)
	err := s.Update(func(st *State) {
		st.DeviceID = "dev-abc"
		st.DeviceToken = "ldk_secret"
		st.SyncEnabled = true
		st.ProjectPaths[PathKey(11, "pay-svc")] = []string{"/home/u/repo/pay-svc"}
	})
	if err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("state.json 应为 0600, got %v", fi.Mode().Perm())
	}
	// 重新打开可读回
	s2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	st := s2.Get()
	if st.DeviceID != "dev-abc" || st.ProjectPaths["11:pay-svc"][0] != "/home/u/repo/pay-svc" {
		t.Fatalf("读回不一致: %+v", st)
	}
}

func TestGetReturnsCopy(t *testing.T) {
	s, _ := Open(t.TempDir())
	st := s.Get()
	st.ProjectPaths["11:x"] = []string{"/tmp"}
	if len(s.Get().ProjectPaths) != 0 {
		t.Fatal("Get 应返回深拷贝，外部修改不得影响内部状态")
	}
}

func TestPathKey(t *testing.T) {
	if PathKey(11, "pay-svc") != "11:pay-svc" {
		t.Fatal("PathKey 格式应为 <pid>:<slug>")
	}
}
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd daemon && go test ./internal/state/`
Expected: FAIL（包不存在）

- [ ] **Step 3: 实现**

`daemon/internal/state/state.go`：

```go
// Package state 管理 daemon 的持久状态 state.json（0600、原子写）。
// device_token 是唯一落盘凭据；newapi token 永不落此文件。
package state

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

type Account struct {
	DisplayName string `json:"display_name"`
	Email       string `json:"email"`
}

type Group struct {
	ID   int64  `json:"id"`
	Slug string `json:"slug"`
	Name string `json:"name"`
}

type Binding struct {
	ProfileID int64  `json:"profile_id"`
	Tool      string `json:"tool"`
	Name      string `json:"name"`
	Slug      string `json:"slug"`
}

type Project struct {
	Slug       string `json:"slug"`
	Name       string `json:"name"`
	TargetHint string `json:"target_hint"`
	Enabled    bool   `json:"enabled"`
}

type RegionApplied struct {
	RevisionID *int64 `json:"revision_id"` // 发布覆盖竞态下可空（对账以 checksum 为准）
	Checksum   string `json:"checksum"`
	AppliedAt  string `json:"applied_at"`
}

type LastApply struct {
	Base   *RegionApplied           `json:"base,omitempty"`
	Groups map[string]RegionApplied `json:"groups"` // key = profileId 十进制串
}

type State struct {
	ServerURL             string               `json:"server_url,omitempty"`
	DeviceID              string               `json:"device_id,omitempty"`
	DeviceToken           string               `json:"device_token,omitempty"`
	Account               *Account             `json:"account,omitempty"`
	Group                 *Group               `json:"group,omitempty"`
	SyncEnabled           bool                 `json:"sync_enabled"`
	InitialApplyConfirmed bool                 `json:"initial_apply_confirmed"`
	Bindings              []Binding            `json:"bindings"`
	ProjectPaths          map[string][]string  `json:"project_paths"`
	ProfileProjects       map[string][]Project `json:"profile_projects"`
	LastApply             LastApply            `json:"last_apply"`
	PendingScopes         map[string][]string  `json:"pending_scopes"`
	LastSeenEtag          string               `json:"last_seen_etag,omitempty"`
	LastPollAt            string               `json:"last_poll_at,omitempty"`
}

func PathKey(profileID int64, slug string) string {
	return fmt.Sprintf("%d:%s", profileID, slug)
}

type Store struct {
	mu   sync.Mutex
	path string
	st   State
}

func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("创建状态目录: %w", err)
	}
	s := &Store{path: filepath.Join(dir, "state.json")}
	b, err := os.ReadFile(s.path)
	switch {
	case os.IsNotExist(err):
		// 空态
	case err != nil:
		return nil, fmt.Errorf("读取 state.json: %w", err)
	default:
		if err := json.Unmarshal(b, &s.st); err != nil {
			return nil, fmt.Errorf("解析 state.json: %w", err)
		}
	}
	normalize(&s.st)
	return s, nil
}

func normalize(st *State) {
	if st.Bindings == nil {
		st.Bindings = []Binding{}
	}
	if st.ProjectPaths == nil {
		st.ProjectPaths = map[string][]string{}
	}
	if st.ProfileProjects == nil {
		st.ProfileProjects = map[string][]Project{}
	}
	if st.LastApply.Groups == nil {
		st.LastApply.Groups = map[string]RegionApplied{}
	}
	if st.PendingScopes == nil {
		st.PendingScopes = map[string][]string{}
	}
}

func (s *Store) Get() State {
	s.mu.Lock()
	defer s.mu.Unlock()
	return clone(s.st)
}

func clone(st State) State {
	// 经 JSON 往返做深拷贝：State 规模小、调用频率低，正确性优先
	b, _ := json.Marshal(st)
	var out State
	_ = json.Unmarshal(b, &out)
	normalize(&out)
	return out
}

func (s *Store) Update(fn func(*State)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := clone(s.st)
	fn(&next)
	normalize(&next)
	b, err := json.MarshalIndent(next, "", "  ")
	if err != nil {
		return fmt.Errorf("序列化 state: %w", err)
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return fmt.Errorf("写临时 state: %w", err)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		return fmt.Errorf("原子替换 state: %w", err)
	}
	s.st = next
	return nil
}
```

- [ ] **Step 4: 跑测试通过**

Run: `cd daemon && go test ./internal/state/`
Expected: PASS（4 个用例）

- [ ] **Step 5: Commit**

```bash
git add daemon/internal/state/
git commit -m "feat(daemon): state.json 原子读写（0600、深拷贝快照）"
```
