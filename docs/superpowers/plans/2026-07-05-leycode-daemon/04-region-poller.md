# Leycode Daemon（Go · WSL 侧）Plan · Part 4/5 — Task D8–D9（区级编排/长轮询）

> 本文件是该实现计划的一部分。全局约束、契约附录与任务索引见 [00-overview.md](00-overview.md)——执行任何任务前先读它。任务按编号顺序执行。

### Task D8: applier · 区级编排（多文件夹聚合 + checksum 校验 + 项目消失清理）

**Files:**
- Create: `daemon/internal/applier/region.go`
- Test: `daemon/internal/applier/region_test.go`

**Interfaces:**
- Produces:
  - `applier.RegionInput{Region string; ProfileID, RevisionID int64; Checksum string; Files []hubapi.ConfigFile; Projects []hubapi.ConfigProject; NewapiToken string}`
  - `applier.Outcome{Result string; Changed bool; AppliedScopes, PendingScopes []string; FolderErrors map[string]string; Restores []RestoreOutcome; Detail string}`（`Result ∈ changed|noop|partial|fail`；`FolderErrors` key = `"<slug>|<root>"`）
  - `applier.ErrChecksumMismatch`（sentinel；命中时整区放弃、调用侧记 audit error、不回执）
  - `applier.Apply(log *slog.Logger, in RegionInput, homeDir string, mappings map[string][]string, prevProjects []string, prevMappings map[string][]string, rollback bool) (Outcome, error)`
    - base 区：`mappings` 忽略，目标恒 homeDir 单文件夹
    - group 区：`mappings[slug] = 已映射文件夹`；`prevProjects` = 上一轮该配置集的 enabled 项目 slug、`prevMappings` = 当时映射（项目消失清理用）
- Consumes: D3 `canon.VerifyBase/VerifyGroup/File/Project`、D4 `hubapi.ConfigFile/ConfigProject`、D6/D7 全部。

**行为规格**：
1. 写盘前 checksum 校验（canon 三候选）失败 → 返回 `ErrChecksumMismatch`，不写任何文件。
2. base 区：`.claude/settings.json` 含 tokenPlaceholder（从内容 env 反推）而 `NewapiToken == ""` → `Result=fail`，不写任何文件（spec §6.1 ④「无可用 token 不写半成品」）。占位符替换 = `strings.ReplaceAll(content, placeholder, token)`，仅该文件（token 为 URL-safe 字符集，无 JSON 转义问题）。
3. 权限位：base 的 `.claude/settings.json` → 0600；`executable=true` → 0700；其余 0644（group 区 settings.json 也是 0644——不含 token）。
4. group 区聚合（spec §7.3）：任一文件夹失败 → 区 `fail`（已成功文件夹保留）；无失败但有未映射 enabled 项目 → `partial` + `PendingScopes`；全成且任一文件夹 changed → `changed`；全成且全 noop → `noop`。
5. 项目消失清理：`prevProjects` 中 enabled 而本轮载荷缺席的 slug → 对 `prevMappings[slug]` 每个文件夹 `cleanFolder`；清理失败计入 FolderErrors（→ 区 fail）；发生清理 → changed。
6. base 区无 partial（单 scope）。

- [ ] **Step 1: 写失败测试**

`daemon/internal/applier/region_test.go`：

```go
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd daemon && go test ./internal/applier/ -run "TestBase|TestChecksum|TestGroup|TestDisappeared"`
Expected: FAIL（`Apply` 未定义）

- [ ] **Step 3: 实现 region.go**

```go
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
```

- [ ] **Step 4: 跑测试通过**

Run: `cd daemon && go test ./internal/applier/`
Expected: PASS（全部 applier 用例）

- [ ] **Step 5: Commit**

```bash
git add daemon/internal/applier/
git commit -m "feat(daemon): 区级 apply 编排（checksum 校验、token 替换、多文件夹聚合、项目消失清理）"
```

---

### Task D9: poller（长轮询循环）

**Files:**
- Create: `daemon/internal/poller/poller.go`
- Test: `daemon/internal/poller/poller_test.go`

**Interfaces:**
- Produces:
  - `poller.Hooks` 接口：`PollInfo() (loggedIn, authInvalid bool, etag, intent string)`、`OnSettings(hubapi.ClientSettings)`、`HandlePayload(resp *hubapi.ConfigResponse, intent string)`、`OnAuthInvalid(message string)`、`OnNetError(message string, consecutive int)`、`OnRecovered()`
  - `poller.New(api func() *hubapi.Client, hooks Hooks, log *slog.Logger) *Poller`（字段 `BackoffBase`（默认 1s）、`MinCycle`（默认 1s）可注入加速测试）
  - `(*Poller) Run()`（goroutine 中调用）、`Wake()`（状态变化后唤醒/解除停轮询）、`Stop()`
- Consumes: D4 `hubapi`。Task D10 的 Core 实现 Hooks。

**行为规格**：
1. `!loggedIn || authInvalid` → 停在 Wake/Stop 上（不轮询）。
2. settings：启动时与每 10 分钟经 `api.Settings`（带缓存 etag）刷新，成功后 `OnSettings`；失败沿用当前值（默认 `{25,true,true}`），只记日志。
3. 稳态请求：`wait=settings.longPollWait`、`intent` 来自 PollInfo、`force=0`；`settings.etagEnabled && etag != ""` 才带 `ifNoneMatch`。
4. 200 → `HandlePayload`；304 → 直接下一轮。
5. 401/403 → `OnAuthInvalid`（Hooks 置位后 PollInfo 返回 authInvalid=true → 循环自然停轮询）。
6. 其他错误 → `OnNetError(msg, n)` + 指数退避 `BackoffBase*2^(n-1)` 上限 60s；成功后 `OnRecovered`。
7. 单轮 < MinCycle 时补足睡眠（防假中台 / wait=0 紧循环）。
8. 每轮 debug 日志（intent/etag 有无/status）；状态迁移 info 日志。

- [ ] **Step 1: 写失败测试**

`daemon/internal/poller/poller_test.go`：

```go
package poller

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"leycode-daemon/internal/hubapi"
)

func nopLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

type fakeHooks struct {
	mu          sync.Mutex
	loggedIn    bool
	authInvalid bool
	etag        string
	intent      string
	payloads    []string // 收到的 etag 序列
	authMsgs    []string
	netErrs     []int
	recovered   int
}

func (f *fakeHooks) PollInfo() (bool, bool, string, string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.loggedIn, f.authInvalid, f.etag, f.intent
}
func (f *fakeHooks) OnSettings(hubapi.ClientSettings) {}
func (f *fakeHooks) HandlePayload(resp *hubapi.ConfigResponse, intent string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.payloads = append(f.payloads, resp.Etag)
	f.etag = resp.Etag
}
func (f *fakeHooks) OnAuthInvalid(msg string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.authInvalid = true
	f.authMsgs = append(f.authMsgs, msg)
}
func (f *fakeHooks) OnNetError(msg string, n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.netErrs = append(f.netErrs, n)
}
func (f *fakeHooks) OnRecovered() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.recovered++
}

func newTestPoller(t *testing.T, url string, h *fakeHooks) *Poller {
	t.Helper()
	api, err := hubapi.New(url, func() string { return "ldk_t" }, nopLog())
	if err != nil {
		t.Fatal(err)
	}
	p := New(func() *hubapi.Client { return api }, h, nopLog())
	p.BackoffBase = time.Millisecond
	p.MinCycle = time.Millisecond
	return p
}

func settingsHandler(w http.ResponseWriter) {
	w.Header().Set("ETag", "s1")
	io.WriteString(w, `{"clientSettings":{"longPollWait":0,"etagEnabled":true,"failureRollback":true}}`)
}

func TestPollThenNotModified(t *testing.T) {
	var mu sync.Mutex
	seen := []string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/device/settings" {
			settingsHandler(w)
			return
		}
		mu.Lock()
		seen = append(seen, r.URL.Query().Get("ifNoneMatch"))
		mu.Unlock()
		if r.URL.Query().Get("ifNoneMatch") == "e1" {
			w.WriteHeader(304)
			return
		}
		io.WriteString(w, `{"base":null,"basePending":true,"baseDisabled":false,"groups":[],"etag":"e1"}`)
	}))
	defer srv.Close()
	h := &fakeHooks{loggedIn: true, intent: "check"}
	p := newTestPoller(t, srv.URL, h)
	go p.Run()
	defer p.Stop()
	time.Sleep(300 * time.Millisecond)
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.payloads) != 1 || h.payloads[0] != "e1" {
		t.Fatalf("应恰好一次 HandlePayload（后续 304）：%v", h.payloads)
	}
}

func TestAuthInvalidParksLoop(t *testing.T) {
	var mu sync.Mutex
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/device/settings" {
			settingsHandler(w)
			return
		}
		mu.Lock()
		hits++
		mu.Unlock()
		w.WriteHeader(401)
		io.WriteString(w, `{"error":"DEVICE_TOKEN_INVALID","message":"移出分组"}`)
	}))
	defer srv.Close()
	h := &fakeHooks{loggedIn: true, intent: "check"}
	p := newTestPoller(t, srv.URL, h)
	go p.Run()
	defer p.Stop()
	time.Sleep(300 * time.Millisecond)
	mu.Lock()
	got := hits
	mu.Unlock()
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.authMsgs) != 1 || got != 1 {
		t.Fatalf("401 后应停轮询: hits=%d msgs=%v", got, h.authMsgs)
	}
}

func TestNetErrorBackoffAndRecover(t *testing.T) {
	var mu sync.Mutex
	failuresLeft := 2
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/device/settings" {
			settingsHandler(w)
			return
		}
		mu.Lock()
		f := failuresLeft
		if failuresLeft > 0 {
			failuresLeft--
		}
		mu.Unlock()
		if f > 0 {
			w.WriteHeader(500)
			io.WriteString(w, `{"error":"INTERNAL","message":"boom"}`)
			return
		}
		io.WriteString(w, `{"base":null,"basePending":true,"baseDisabled":false,"groups":[],"etag":"e2"}`)
	}))
	defer srv.Close()
	h := &fakeHooks{loggedIn: true, intent: "check"}
	p := newTestPoller(t, srv.URL, h)
	go p.Run()
	defer p.Stop()
	time.Sleep(400 * time.Millisecond)
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.netErrs) != 2 || h.netErrs[0] != 1 || h.netErrs[1] != 2 {
		t.Fatalf("连续失败计数错误: %v", h.netErrs)
	}
	if h.recovered != 1 || len(h.payloads) == 0 {
		t.Fatalf("恢复后应 OnRecovered 并继续: recovered=%d payloads=%v", h.recovered, h.payloads)
	}
}
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd daemon && go test ./internal/poller/`
Expected: FAIL（包不存在）

- [ ] **Step 3: 实现**

`daemon/internal/poller/poller.go`：

```go
// Package poller 实现长轮询循环（spec §7.1 / 块四 §6.1-§6.2）。
// 关键：轮询不受同步开关影响（intent 决定是否取 token / 是否落盘由 Hooks 定）。
package poller

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"leycode-daemon/internal/hubapi"
)

type Hooks interface {
	PollInfo() (loggedIn, authInvalid bool, etag, intent string)
	OnSettings(hubapi.ClientSettings)
	HandlePayload(resp *hubapi.ConfigResponse, intent string)
	OnAuthInvalid(message string)
	OnNetError(message string, consecutive int)
	OnRecovered()
}

var defaultSettings = hubapi.ClientSettings{LongPollWait: 25, EtagEnabled: true, FailureRollback: true}

type Poller struct {
	api   func() *hubapi.Client
	hooks Hooks
	log   *slog.Logger

	BackoffBase time.Duration
	MinCycle    time.Duration

	settings     hubapi.ClientSettings
	settingsEtag string
	settingsAt   time.Time

	wake chan struct{}
	stop chan struct{}
}

func New(api func() *hubapi.Client, hooks Hooks, log *slog.Logger) *Poller {
	return &Poller{
		api: api, hooks: hooks, log: log,
		BackoffBase: time.Second, MinCycle: time.Second,
		settings: defaultSettings,
		wake:     make(chan struct{}, 1),
		stop:     make(chan struct{}),
	}
}

func (p *Poller) Wake() {
	select {
	case p.wake <- struct{}{}:
	default:
	}
}

func (p *Poller) Stop() { close(p.stop) }

func (p *Poller) refreshSettings(api *hubapi.Client) {
	if time.Since(p.settingsAt) < 10*time.Minute {
		return
	}
	s, etag, notMod, err := api.Settings(context.Background(), p.settingsEtag)
	p.settingsAt = time.Now()
	if err != nil {
		p.log.Warn("获取分发参数失败，沿用当前值", "err", err.Error(), "current", p.settings)
		return
	}
	if notMod {
		return
	}
	p.settings, p.settingsEtag = *s, etag
	p.hooks.OnSettings(p.settings)
	p.log.Info("分发参数已更新", "longPollWait", s.LongPollWait, "etagEnabled", s.EtagEnabled, "failureRollback", s.FailureRollback)
}

func (p *Poller) backoff(n int) time.Duration {
	d := p.BackoffBase
	for i := 1; i < n; i++ {
		d *= 2
		if d >= 60*time.Second {
			return 60 * time.Second
		}
	}
	return d
}

func (p *Poller) sleep(d time.Duration) bool { // false = 收到 stop
	select {
	case <-time.After(d):
		return true
	case <-p.wake:
		return true
	case <-p.stop:
		return false
	}
}

func (p *Poller) Run() {
	consecutive := 0
	for {
		select {
		case <-p.stop:
			return
		default:
		}
		loggedIn, authInvalid, etag, intent := p.hooks.PollInfo()
		if !loggedIn || authInvalid {
			select { // 停轮询，等待状态变化
			case <-p.wake:
				continue
			case <-p.stop:
				return
			}
		}
		api := p.api()
		if api == nil {
			if !p.sleep(time.Second) {
				return
			}
			continue
		}
		p.refreshSettings(api)
		start := time.Now()
		q := hubapi.ConfigQuery{Wait: p.settings.LongPollWait, Intent: intent}
		if p.settings.EtagEnabled && etag != "" {
			q.IfNoneMatch = etag
		}
		p.log.Debug("长轮询", "intent", intent, "hasEtag", q.IfNoneMatch != "", "wait", q.Wait)
		resp, notMod, err := api.Config(context.Background(), q)
		switch {
		case err != nil:
			var ae *hubapi.APIError
			if errors.As(err, &ae) && ae.AuthFailed() {
				p.log.Warn("成员门控拒绝，停轮询待重登录", "status", ae.Status, "code", ae.Code)
				p.hooks.OnAuthInvalid(ae.Message)
				continue
			}
			consecutive++
			p.hooks.OnNetError(err.Error(), consecutive)
			if !p.sleep(p.backoff(consecutive)) {
				return
			}
			continue
		case notMod:
			// 304 → 下一轮
		default:
			p.hooks.HandlePayload(resp, intent)
		}
		if consecutive > 0 {
			consecutive = 0
			p.hooks.OnRecovered()
		}
		if el := time.Since(start); el < p.MinCycle {
			if !p.sleep(p.MinCycle - el) {
				return
			}
		}
	}
}
```

- [ ] **Step 4: 跑测试通过**

Run: `cd daemon && go test ./internal/poller/`
Expected: PASS（3 个用例）

- [ ] **Step 5: Commit**

```bash
git add daemon/internal/poller/
git commit -m "feat(daemon): 长轮询循环（settings 刷新、ETag、退避重试、401 停轮询）"
```
