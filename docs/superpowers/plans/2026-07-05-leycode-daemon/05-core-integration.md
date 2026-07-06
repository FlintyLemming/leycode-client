# Leycode Daemon（Go · WSL 侧）Plan · Part 5/5 — Task D10–D11（core/端到端集成）

> 本文件是该实现计划的一部分。全局约束、契约附录与任务索引见 [00-overview.md](00-overview.md)——执行任何任务前先读它。任务按编号顺序执行。

### Task D10: core（命令处理、状态机、事件）+ main 接线

**Files:**
- Create: `daemon/internal/core/core.go`
- Create: `daemon/internal/core/commands.go`
- Create: `daemon/internal/core/snapshot.go`
- Modify: `daemon/cmd/leycode-daemon/main.go`（接线 stdio + core + poller）
- Test: `daemon/internal/core/core_test.go`

**Interfaces:**
- Produces:
  - `core.New(log *slog.Logger, st *state.Store, version, homeDir string, emit func(event string, payload map[string]any)) *Core`
  - `(*Core) Dispatch(cmd string, raw json.RawMessage) (any, *stdio.Error)`（附录 A 全部命令）
  - `(*Core) SetWaker(w interface{ Wake() })`、`(*Core) APIClient() *hubapi.Client`
  - Core 实现 `poller.Hooks`
  - `core.Snapshot`（camelCase json tag，与附录 A 逐字段一致）
- Consumes: D2 state、D3 canon（间接）、D4 hubapi、D5 stdio.Error、D8 applier、D9 poller.Hooks 约定。

**行为规格（关键点，全部要落实现）**：
1. 全局互斥 `c.mu`：命令处理与 HandlePayload 串行；HTTP 长轮询本身在锁外（poller 里）。
2. `adopt_device`：写 state（serverUrl/deviceId/deviceToken/account/group/syncEnabled，`initial_apply_confirmed=false`）、重建 api client、**尽力**调 `ListProfiles` 把服务端已有绑定（幂等复用设备行场景）恢复进 `state.bindings`（失败仅记日志）、清 authInvalid/configAvailable、`waker.Wake()`。
3. `enable_binding`：`AddBinding` → 用返回的 bindings 全集刷新 `state.bindings`（含 name/slug）→ 置 `mapping[pid]=true` → `Config(wait=0, intent=check, force=1)` 抓项目清单存 `profile_projects[pid]` → 返回 `{profileId,name,slug,projects,distributionPaused}`（groups[] 缺席该 pid = 暂停下发，projects 空）。
4. `commit_binding_paths`：校验（绑定存在；每个 enabled 项目 ≥1 路径；路径以 `/` 开头；**全局文件夹唯一**——同一路径不得已属于其他 `pid:slug`）→ 写 `project_paths` → 清 mapping 标记 → `sync&&confirmed` 则 `forceApply(&pid)` 否则置 configAvailable + 发 `config_available`。
5. `cancel_binding` / `disable_binding`：`RemoveBinding` → 删 state.bindings 条目、`last_apply.groups[pid]`、`pending_scopes[pid]`、`profile_projects[pid]`、mapping 标记；**保留 project_paths**、不清盘。
6. `set_project_paths`：校验同 4（paths 非空）；若 slug 在 pending 或新增了路径 → `sync&&confirmed` 时 `forceApply(&pid)`，否则 configAvailable + 事件。
7. `set_sync`：`PUT /api/device/sync` 成功后写 state；`false→true` 且 configAvailable 且 confirmed → `forceApply(nil)`。
8. `apply_now`：未过首次确认 → `NOT_CONFIRMED` 错误；否则 `forceApply(profileId?)`。
9. `confirm_initial_apply`：置位 + `forceApply(nil)`。
10. `logout`：清 deviceId/deviceToken/account/group/bindings/last_apply/pending_scopes/profile_projects/last_seen_etag（保留 server_url、project_paths）；清 flags；daemon 保活转空闲。
11. `forceApply(only)`：`Config(wait=0, intent=apply, force=1, 无 ifNoneMatch)` → ingest → applyAll(evenIfEqual=true)。AuthFailed → 置 authInvalid + `auth_invalid` 事件 + 返回错误。
12. `ingest`（每个 200）：更新 `last_seen_etag`/`last_poll_at`；basePending/baseDisabled 迁移时发 `base_state`；刷新 `profile_projects`；**绑定消失消解**：state.bindings 有而 groups[] 无 → `ListProfiles`（10s 超时）看 `bound`——仍 bound 记日志（暂停下发）；不 bound → 清该绑定与对账项 + `binding_removed` 事件；ListProfiles 失败 → 保守保留 + 日志。
13. `applyAll`：base 区（`resp.Base != nil` 且（evenIfEqual 或 checksum ≠ last_apply.base））、每个 group 区（跳过 mapping 中的；evenIfEqual 或 checksum ≠ last_apply.groups[pid]）各调 `applier.Apply`；`ErrChecksumMismatch` → audit `error` + `apply_result fail` 事件、**不回执**；正常 → 回执 ack（changed/noop 推进 last_apply、清 pending；partial 写 pending 不推进；fail 不推进）+ 每个 Restore 上报 audit `restore`；刷新 failedFolders；发 `apply_result` 事件；结束后 configAvailable = 是否仍有区 checksum ≠ last_apply。
14. 每个命令处理完发 `state_changed`（emitState）。
15. 日志：每个命令入口/出口（cmd、耗时、ok/错误码）；apply 决策（区、diff 原因）；一切 hub 调用失败。

- [ ] **Step 1: 写失败测试**

`daemon/internal/core/core_test.go`：

```go
package core

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"leycode-daemon/internal/state"
)

func nopLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

type emitRec struct {
	mu     sync.Mutex
	events []string
}

func (e *emitRec) emit(event string, payload map[string]any) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.events = append(e.events, event)
}

type nopWaker struct{}

func (nopWaker) Wake() {}

// 最小假中台：me/profiles + binding 增删
func fakeHub(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/device/me/profiles":
			io.WriteString(w, `{"profiles":[{"id":11,"name":"支付组","slug":"pay","updatedAt":"2026-07-05T00:00:00Z","distributionEnabled":true,"bound":false}]}`)
		case r.URL.Path == "/api/device/binding":
			io.WriteString(w, `{"bindings":[{"tool":"claude","profileId":11,"profileName":"支付组","profileSlug":"pay","appliedChecksum":null,"pendingScopes":[],"boundAt":"2026-07-05T00:00:00Z"}]}`)
		case r.URL.Path == "/api/device/config":
			io.WriteString(w, `{"base":null,"basePending":true,"baseDisabled":false,"groups":[{"profileId":11,"revisionId":57,"checksum":"ck","files":[],"projects":[{"slug":"pay-svc","name":"支付服务","targetHint":"","enabled":true}]}],"etag":"base:none|g11:ck"}`)
		default:
			w.WriteHeader(404)
			io.WriteString(w, `{"error":"NOT_FOUND","message":"x"}`)
		}
	}))
}

func newCore(t *testing.T, hubURL string) (*Core, *emitRec) {
	t.Helper()
	st, err := state.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	rec := &emitRec{}
	c := New(nopLog(), st, "test", t.TempDir(), rec.emit)
	c.SetWaker(nopWaker{})
	if hubURL != "" {
		mustDispatch(t, c, "adopt_device", map[string]any{
			"serverUrl": hubURL, "deviceId": "dev-x", "deviceToken": "ldk_t", "syncEnabled": false,
			"group":   map[string]any{"id": 3, "slug": "backend", "name": "后端"},
			"account": map[string]any{"displayName": "张三", "email": "z@x.com"},
		})
	}
	return c, rec
}

func mustDispatch(t *testing.T, c *Core, cmd string, args map[string]any) map[string]any {
	t.Helper()
	if args == nil {
		args = map[string]any{}
	}
	args["id"] = 1
	args["cmd"] = cmd
	raw, _ := json.Marshal(args)
	data, herr := c.Dispatch(cmd, raw)
	if herr != nil {
		t.Fatalf("%s 失败: %s %s", cmd, herr.Code, herr.Message)
	}
	b, _ := json.Marshal(data)
	var m map[string]any
	json.Unmarshal(b, &m)
	return m
}

func TestStatusBeforeAdopt(t *testing.T) {
	c, _ := newCore(t, "")
	snap := mustDispatch(t, c, "status", nil)
	if snap["loggedIn"] != false || snap["daemonVersion"] != "test" {
		t.Fatalf("未登录快照错误: %v", snap)
	}
}

func TestAdoptThenStatus(t *testing.T) {
	hub := fakeHub(t)
	defer hub.Close()
	c, rec := newCore(t, hub.URL)
	snap := mustDispatch(t, c, "status", nil)
	if snap["loggedIn"] != true || snap["deviceId"] != "dev-x" {
		t.Fatalf("%v", snap)
	}
	rec.mu.Lock()
	defer rec.mu.Unlock()
	found := false
	for _, e := range rec.events {
		if e == "state_changed" {
			found = true
		}
	}
	if !found {
		t.Fatal("adopt 后应发 state_changed")
	}
}

func TestEnableCommitValidation(t *testing.T) {
	hub := fakeHub(t)
	defer hub.Close()
	c, _ := newCore(t, hub.URL)
	res := mustDispatch(t, c, "enable_binding", map[string]any{"profileId": 11})
	projects := res["projects"].([]any)
	if len(projects) != 1 {
		t.Fatalf("应抓到项目清单: %v", res)
	}
	// 缺映射 → 拒绝
	raw, _ := json.Marshal(map[string]any{"id": 2, "cmd": "commit_binding_paths", "profileId": 11, "projectPaths": map[string]any{}})
	if _, herr := c.Dispatch("commit_binding_paths", raw); herr == nil {
		t.Fatal("enabled 项目无映射应拒绝提交")
	}
	// 相对路径 → 拒绝
	raw, _ = json.Marshal(map[string]any{"id": 3, "cmd": "commit_binding_paths", "profileId": 11,
		"projectPaths": map[string]any{"pay-svc": []string{"repo/pay"}}})
	if _, herr := c.Dispatch("commit_binding_paths", raw); herr == nil {
		t.Fatal("非绝对路径应拒绝")
	}
	// 正常提交（sync off → 不触发网络 apply）
	snap := mustDispatch(t, c, "commit_binding_paths", map[string]any{"profileId": 11,
		"projectPaths": map[string]any{"pay-svc": []string{"/home/u/repo/pay"}}})
	pp := snap["projectPaths"].(map[string]any)
	if pp["11:pay-svc"] == nil {
		t.Fatalf("映射未写入: %v", snap)
	}
}

func TestFolderUniquenessAcrossBindings(t *testing.T) {
	hub := fakeHub(t)
	defer hub.Close()
	c, _ := newCore(t, hub.URL)
	mustDispatch(t, c, "enable_binding", map[string]any{"profileId": 11})
	mustDispatch(t, c, "commit_binding_paths", map[string]any{"profileId": 11,
		"projectPaths": map[string]any{"pay-svc": []string{"/home/u/repo/pay"}}})
	// 同一路径给另一 slug → 拒绝
	raw, _ := json.Marshal(map[string]any{"id": 9, "cmd": "set_project_paths",
		"profileId": 11, "slug": "other", "paths": []string{"/home/u/repo/pay"}})
	if _, herr := c.Dispatch("set_project_paths", raw); herr == nil {
		t.Fatal("一个文件夹全局至多归属一个（配置集 × 项目）")
	}
}

func TestLogoutClearsCredentialsKeepsPaths(t *testing.T) {
	hub := fakeHub(t)
	defer hub.Close()
	c, _ := newCore(t, hub.URL)
	mustDispatch(t, c, "enable_binding", map[string]any{"profileId": 11})
	mustDispatch(t, c, "commit_binding_paths", map[string]any{"profileId": 11,
		"projectPaths": map[string]any{"pay-svc": []string{"/home/u/repo/pay"}}})
	snap := mustDispatch(t, c, "logout", nil)
	if snap["loggedIn"] != false || snap["deviceId"] != "" {
		t.Fatalf("logout 应清凭据: %v", snap)
	}
	if snap["projectPaths"].(map[string]any)["11:pay-svc"] == nil {
		t.Fatal("logout 应保留 project_paths（重新启用免重选）")
	}
}

func TestApplyNowRequiresConfirm(t *testing.T) {
	hub := fakeHub(t)
	defer hub.Close()
	c, _ := newCore(t, hub.URL)
	raw, _ := json.Marshal(map[string]any{"id": 4, "cmd": "apply_now"})
	if _, herr := c.Dispatch("apply_now", raw); herr == nil || herr.Code != "NOT_CONFIRMED" {
		t.Fatalf("未确认前 apply_now 应拒绝: %v", herr)
	}
}
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd daemon && go test ./internal/core/`
Expected: FAIL（包不存在）

- [ ] **Step 3: 实现 snapshot.go**

```go
package core

import (
	"leycode-daemon/internal/state"
)

type SnapAccount struct {
	DisplayName string `json:"displayName"`
	Email       string `json:"email"`
}

type SnapGroup struct {
	ID   int64  `json:"id"`
	Slug string `json:"slug"`
	Name string `json:"name"`
}

type SnapBinding struct {
	ProfileID int64  `json:"profileId"`
	Tool      string `json:"tool"`
	Name      string `json:"name"`
	Slug      string `json:"slug"`
}

type SnapProject struct {
	Slug       string `json:"slug"`
	Name       string `json:"name"`
	TargetHint string `json:"targetHint"`
	Enabled    bool   `json:"enabled"`
}

type SnapApplied struct {
	RevisionID *int64 `json:"revisionId"`
	Checksum   string `json:"checksum"`
	AppliedAt  string `json:"appliedAt"`
}

type SnapLastApply struct {
	Base   *SnapApplied           `json:"base"`
	Groups map[string]SnapApplied `json:"groups"`
}

type Snapshot struct {
	DaemonVersion         string                   `json:"daemonVersion"`
	LoggedIn              bool                     `json:"loggedIn"`
	ServerURL             string                   `json:"serverUrl"`
	DeviceID              string                   `json:"deviceId"`
	Account               *SnapAccount             `json:"account"`
	Group                 *SnapGroup               `json:"group"`
	SyncEnabled           bool                     `json:"syncEnabled"`
	InitialApplyConfirmed bool                     `json:"initialApplyConfirmed"`
	Bindings              []SnapBinding            `json:"bindings"`
	ProjectPaths          map[string][]string      `json:"projectPaths"`
	ProfileProjects       map[string][]SnapProject `json:"profileProjects"`
	LastApply             SnapLastApply            `json:"lastApply"`
	PendingScopes         map[string][]string      `json:"pendingScopes"`
	FailedFolders         map[string]string        `json:"failedFolders"`
	MappingInProgress     []int64                  `json:"mappingInProgress"`
	LastSeenEtag          string                   `json:"lastSeenEtag"`
	LastPollAt            string                   `json:"lastPollAt"`
	BasePending           bool                     `json:"basePending"`
	BaseDisabled          bool                     `json:"baseDisabled"`
	ConfigAvailable       bool                     `json:"configAvailable"`
	Offline               bool                     `json:"offline"`
	AuthInvalid           bool                     `json:"authInvalid"`
	LastError             string                   `json:"lastError"`
}

// snapshotLocked 组装快照；调用前须持有 c.mu。
func (c *Core) snapshotLocked() Snapshot {
	st := c.st.Get()
	snap := Snapshot{
		DaemonVersion:         c.version,
		LoggedIn:              st.DeviceToken != "",
		ServerURL:             st.ServerURL,
		DeviceID:              st.DeviceID,
		SyncEnabled:           st.SyncEnabled,
		InitialApplyConfirmed: st.InitialApplyConfirmed,
		Bindings:              []SnapBinding{},
		ProjectPaths:          st.ProjectPaths,
		ProfileProjects:       map[string][]SnapProject{},
		LastApply:             SnapLastApply{Groups: map[string]SnapApplied{}},
		PendingScopes:         st.PendingScopes,
		FailedFolders:         c.failedFolders,
		MappingInProgress:     []int64{},
		LastSeenEtag:          st.LastSeenEtag,
		LastPollAt:            st.LastPollAt,
		BasePending:           c.basePending,
		BaseDisabled:          c.baseDisabled,
		ConfigAvailable:       c.configAvailable,
		Offline:               c.offline,
		AuthInvalid:           c.authInvalid,
		LastError:             c.lastError,
	}
	if st.Account != nil {
		snap.Account = &SnapAccount{DisplayName: st.Account.DisplayName, Email: st.Account.Email}
	}
	if st.Group != nil {
		snap.Group = &SnapGroup{ID: st.Group.ID, Slug: st.Group.Slug, Name: st.Group.Name}
	}
	for _, b := range st.Bindings {
		snap.Bindings = append(snap.Bindings, SnapBinding{ProfileID: b.ProfileID, Tool: b.Tool, Name: b.Name, Slug: b.Slug})
	}
	for k, ps := range st.ProfileProjects {
		var out []SnapProject
		for _, p := range ps {
			out = append(out, SnapProject{Slug: p.Slug, Name: p.Name, TargetHint: p.TargetHint, Enabled: p.Enabled})
		}
		snap.ProfileProjects[k] = out
	}
	if st.LastApply.Base != nil {
		snap.LastApply.Base = &SnapApplied{RevisionID: st.LastApply.Base.RevisionID, Checksum: st.LastApply.Base.Checksum, AppliedAt: st.LastApply.Base.AppliedAt}
	}
	for k, a := range st.LastApply.Groups {
		snap.LastApply.Groups[k] = SnapApplied{RevisionID: a.RevisionID, Checksum: a.Checksum, AppliedAt: a.AppliedAt}
	}
	for pid := range c.mapping {
		snap.MappingInProgress = append(snap.MappingInProgress, pid)
	}
	return snap
}

func (c *Core) emitStateLocked() {
	c.emit("state_changed", map[string]any{"snapshot": c.snapshotLocked()})
}

func projectsToState(ps []SnapProject) []state.Project {
	var out []state.Project
	for _, p := range ps {
		out = append(out, state.Project{Slug: p.Slug, Name: p.Name, TargetHint: p.TargetHint, Enabled: p.Enabled})
	}
	return out
}
```

- [ ] **Step 4: 实现 core.go**

```go
// Package core 是 daemon 的状态机：命令处理（stdio）与长轮询回调（poller）
// 都经全局互斥串行化；HTTP 长轮询本体在锁外。
package core

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"leycode-daemon/internal/applier"
	"leycode-daemon/internal/hubapi"
	"leycode-daemon/internal/state"
)

type Core struct {
	mu  sync.Mutex
	log *slog.Logger
	st  *state.Store

	version string
	homeDir string

	api   *hubapi.Client
	emit  func(event string, payload map[string]any)
	waker interface{ Wake() }

	settings hubapi.ClientSettings

	mapping         map[int64]bool // 启用向导进行中
	configAvailable bool
	offline         bool
	authInvalid     bool
	basePending     bool
	baseDisabled    bool
	lastError       string
	failedFolders   map[string]string
}

func New(log *slog.Logger, st *state.Store, version, homeDir string, emit func(string, map[string]any)) *Core {
	c := &Core{
		log: log, st: st, version: version, homeDir: homeDir, emit: emit,
		settings:      hubapi.ClientSettings{LongPollWait: 25, EtagEnabled: true, FailureRollback: true},
		mapping:       map[int64]bool{},
		failedFolders: map[string]string{},
	}
	if s := st.Get(); s.ServerURL != "" {
		c.rebuildAPI(s.ServerURL)
	}
	return c
}

func (c *Core) SetWaker(w interface{ Wake() }) { c.waker = w }

func (c *Core) rebuildAPI(serverURL string) {
	api, err := hubapi.New(serverURL, func() string { return c.st.Get().DeviceToken }, c.log)
	if err != nil {
		c.log.Error("构建 hub 客户端失败", "serverUrl", serverURL, "err", err.Error())
		return
	}
	c.api = api
}

func (c *Core) APIClient() *hubapi.Client {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.api
}

// ---- poller.Hooks ----

func (c *Core) PollInfo() (bool, bool, string, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	st := c.st.Get()
	intent := "check"
	if st.SyncEnabled && st.InitialApplyConfirmed {
		intent = "apply"
	}
	return st.DeviceToken != "", c.authInvalid, st.LastSeenEtag, intent
}

func (c *Core) OnSettings(s hubapi.ClientSettings) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.settings = s
}

func (c *Core) OnAuthInvalid(message string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.setAuthInvalidLocked(message)
	c.emitStateLocked()
}

func (c *Core) setAuthInvalidLocked(message string) {
	if !c.authInvalid {
		c.authInvalid = true
		c.lastError = "需要重新登录：" + message
		c.emit("auth_invalid", map[string]any{"message": message})
		c.log.Warn("鉴权失效", "message", message)
	}
}

func (c *Core) OnNetError(message string, consecutive int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lastError = message
	if !c.offline {
		c.offline = true
		c.emit("poll_error", map[string]any{"message": message})
		c.emitStateLocked()
	}
	c.log.Warn("轮询失败", "consecutive", consecutive, "err", message)
}

func (c *Core) OnRecovered() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.offline {
		c.offline = false
		c.lastError = ""
		c.emit("poll_recovered", map[string]any{})
		c.emitStateLocked()
		c.log.Info("网络已恢复")
	}
}

func (c *Core) HandlePayload(resp *hubapi.ConfigResponse, intent string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	prev := c.st.Get().ProfileProjects
	c.ingestLocked(resp)
	if intent == "apply" {
		c.applyAllLocked(resp, nil, false, prev)
	} else {
		d := c.differsLocked(resp)
		if d && !c.configAvailable {
			c.emit("config_available", map[string]any{})
			c.log.Info("发现新配置（check 轮询）", "etag", resp.Etag)
		}
		c.configAvailable = d
	}
	c.emitStateLocked()
}

// ---- payload 处理 ----

func pidKey(pid int64) string { return strconv.FormatInt(pid, 10) }

func (c *Core) differsLocked(resp *hubapi.ConfigResponse) bool {
	st := c.st.Get()
	if resp.Base != nil && (st.LastApply.Base == nil || st.LastApply.Base.Checksum != resp.Base.Checksum) {
		return true
	}
	for _, g := range resp.Groups {
		la, ok := st.LastApply.Groups[pidKey(g.ProfileID)]
		if !ok || la.Checksum != g.Checksum {
			return true
		}
	}
	return false
}

func (c *Core) ingestLocked(resp *hubapi.ConfigResponse) {
	if resp.BasePending != c.basePending || resp.BaseDisabled != c.baseDisabled {
		c.basePending, c.baseDisabled = resp.BasePending, resp.BaseDisabled
		c.emit("base_state", map[string]any{"pending": c.basePending, "disabled": c.baseDisabled})
		c.log.Info("基础配置状态迁移", "pending", c.basePending, "disabled", c.baseDisabled)
	}
	present := map[int64]bool{}
	for _, g := range resp.Groups {
		present[g.ProfileID] = true
	}
	st := c.st.Get()
	var removed []state.Binding
	for _, b := range st.Bindings {
		if present[b.ProfileID] || c.mapping[b.ProfileID] {
			continue
		}
		// 消失消解：暂停下发 vs 已删除（偏离说明 #6）
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		profiles, err := c.api.ListProfiles(ctx)
		cancel()
		if err != nil {
			c.log.Warn("绑定消失但 me/profiles 查询失败，保守保留", "profileId", b.ProfileID, "err", err.Error())
			continue
		}
		stillBound := false
		for _, p := range profiles {
			if p.ID == b.ProfileID && p.Bound {
				stillBound = true
			}
		}
		if stillBound {
			c.log.Info("配置集暂停下发（保留对账）", "profileId", b.ProfileID, "name", b.Name)
			continue
		}
		removed = append(removed, b)
	}
	c.st.Update(func(s *state.State) {
		s.LastSeenEtag = resp.Etag
		s.LastPollAt = time.Now().UTC().Format(time.RFC3339)
		for _, g := range resp.Groups {
			var ps []state.Project
			for _, p := range g.Projects {
				ps = append(ps, state.Project{Slug: p.Slug, Name: p.Name, TargetHint: p.TargetHint, Enabled: p.Enabled})
			}
			s.ProfileProjects[pidKey(g.ProfileID)] = ps
		}
		for _, rb := range removed {
			var keep []state.Binding
			for _, b := range s.Bindings {
				if b.ProfileID != rb.ProfileID {
					keep = append(keep, b)
				}
			}
			s.Bindings = keep
			delete(s.LastApply.Groups, pidKey(rb.ProfileID))
			delete(s.PendingScopes, pidKey(rb.ProfileID))
			delete(s.ProfileProjects, pidKey(rb.ProfileID))
		}
	})
	for _, rb := range removed {
		c.emit("binding_removed", map[string]any{"profileId": rb.ProfileID, "name": rb.Name})
		c.log.Info("配置集已被中台移除，本地文件保留", "profileId", rb.ProfileID, "name", rb.Name)
	}
}

func (c *Core) applyAllLocked(resp *hubapi.ConfigResponse, only *int64, evenIfEqual bool, prevProjects map[string][]state.Project) {
	st := c.st.Get()
	if only == nil && resp.Base != nil {
		diff := st.LastApply.Base == nil || st.LastApply.Base.Checksum != resp.Base.Checksum
		if evenIfEqual || diff {
			in := applier.RegionInput{Region: "base", RevisionID: resp.Base.RevisionID,
				Checksum: resp.Base.Checksum, Files: resp.Base.Files, NewapiToken: resp.Base.NewapiToken}
			c.applyRegionLocked(in, "", nil, nil)
		}
	}
	for _, g := range resp.Groups {
		if only != nil && *only != g.ProfileID {
			continue
		}
		if c.mapping[g.ProfileID] {
			c.log.Info("配置集映射向导进行中，跳过 apply", "profileId", g.ProfileID)
			continue
		}
		la, ok := st.LastApply.Groups[pidKey(g.ProfileID)]
		if !evenIfEqual && ok && la.Checksum == g.Checksum {
			continue // 200 全等静默（spec §7.1）
		}
		name := ""
		for _, b := range st.Bindings {
			if b.ProfileID == g.ProfileID {
				name = b.Name
			}
		}
		in := applier.RegionInput{Region: "group", ProfileID: g.ProfileID, RevisionID: g.RevisionID,
			Checksum: g.Checksum, Files: g.Files, Projects: g.Projects}
		prevSlugs, prevMaps := prevInfo(prevProjects[pidKey(g.ProfileID)], st.ProjectPaths, g.ProfileID)
		c.applyRegionLocked(in, name, prevSlugs, prevMaps)
	}
	// pending 的配置集若本轮未出现（如暂停下发）保持原状
	c.configAvailable = c.differsLocked(resp)
}

func prevInfo(prev []state.Project, paths map[string][]string, pid int64) ([]string, map[string][]string) {
	var slugs []string
	maps := map[string][]string{}
	for _, p := range prev {
		if !p.Enabled {
			continue
		}
		slugs = append(slugs, p.Slug)
		maps[p.Slug] = paths[state.PathKey(pid, p.Slug)]
	}
	return slugs, maps
}

func (c *Core) applyRegionLocked(in applier.RegionInput, profileName string, prevSlugs []string, prevMaps map[string][]string) {
	st := c.st.Get()
	mappings := map[string][]string{}
	if in.Region == "group" {
		for _, p := range in.Projects {
			mappings[p.Slug] = st.ProjectPaths[state.PathKey(in.ProfileID, p.Slug)]
		}
	}
	c.log.Info("开始 apply", "region", in.Region, "profileId", in.ProfileID, "checksum", in.Checksum)
	outcome, err := applier.Apply(c.log, in, c.homeDir, mappings, prevSlugs, prevMaps, c.settings.FailureRollback)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	rev := in.RevisionID
	var pidPtr *int64
	if in.Region == "group" {
		pidPtr = &in.ProfileID
	}
	if errors.Is(err, applier.ErrChecksumMismatch) {
		c.lastError = fmt.Sprintf("配置校验失败（%s 区），本轮放弃", in.Region)
		if aerr := c.api.Audit(ctx, hubapi.AuditBody{Action: "error", Tool: "claude", Region: in.Region,
			ProfileID: pidPtr, RevisionID: &rev, Checksum: in.Checksum, Result: "fail",
			Detail: "checksum 校验不符，未落盘"}); aerr != nil {
			c.log.Warn("audit 上报失败", "err", aerr.Error())
		}
		c.emit("apply_result", map[string]any{"region": in.Region, "profileId": in.ProfileID,
			"profileName": profileName, "result": "fail", "detail": "checksum 校验不符，未落盘"})
		return
	}
	// restore 事件上报
	for _, r := range outcome.Restores {
		res := "ok"
		if !r.OK {
			res = "fail"
		}
		if aerr := c.api.Audit(ctx, hubapi.AuditBody{Action: "restore", Tool: "claude", Region: in.Region,
			ProfileID: pidPtr, RevisionID: &rev, Checksum: in.Checksum, Result: res, Detail: r.Detail}); aerr != nil {
			c.log.Warn("restore 审计上报失败", "err", aerr.Error())
		}
	}
	// 回执
	ack := hubapi.AckBody{Region: in.Region, Tool: "claude", ProfileID: pidPtr, RevisionID: &rev,
		Checksum: in.Checksum, Result: outcome.Result, AppliedScopes: outcome.AppliedScopes,
		PendingScopes: outcome.PendingScopes, Detail: outcome.Detail}
	if aerr := c.api.Ack(ctx, ack); aerr != nil {
		c.log.Warn("apply 回执失败（本地状态照常推进）", "err", aerr.Error())
	}
	// 本地对账推进
	now := time.Now().UTC().Format(time.RFC3339)
	c.st.Update(func(s *state.State) {
		switch outcome.Result {
		case "changed", "noop":
			ra := state.RegionApplied{RevisionID: &rev, Checksum: in.Checksum, AppliedAt: now}
			if in.Region == "base" {
				s.LastApply.Base = &ra
			} else {
				s.LastApply.Groups[pidKey(in.ProfileID)] = ra
				delete(s.PendingScopes, pidKey(in.ProfileID))
			}
		case "partial":
			s.PendingScopes[pidKey(in.ProfileID)] = outcome.PendingScopes
		}
	})
	// failedFolders 刷新（按区前缀替换）
	prefix := "base:"
	if in.Region == "group" {
		prefix = pidKey(in.ProfileID) + ":"
	}
	for k := range c.failedFolders {
		if len(k) >= len(prefix) && k[:len(prefix)] == prefix {
			delete(c.failedFolders, k)
		}
	}
	for k, v := range outcome.FolderErrors {
		c.failedFolders[prefix+k] = v
	}
	if outcome.Result == "fail" {
		c.lastError = outcome.Detail
	}
	c.emit("apply_result", map[string]any{"region": in.Region, "profileId": in.ProfileID,
		"profileName": profileName, "result": outcome.Result, "detail": outcome.Detail})
	c.log.Info("apply 完成", "region", in.Region, "profileId", in.ProfileID, "result", outcome.Result, "detail", outcome.Detail)
}

// forceApplyLocked：check→apply 转换一律 force=1（spec §7.1）。
func (c *Core) forceApplyLocked(only *int64) error {
	if c.api == nil || c.st.Get().DeviceToken == "" {
		return fmt.Errorf("未登录")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	prev := c.st.Get().ProfileProjects
	resp, _, err := c.api.Config(ctx, hubapi.ConfigQuery{Wait: 0, Intent: "apply", Force: true})
	if err != nil {
		var ae *hubapi.APIError
		if errors.As(err, &ae) && ae.AuthFailed() {
			c.setAuthInvalidLocked(ae.Message)
		}
		return err
	}
	c.ingestLocked(resp)
	c.applyAllLocked(resp, only, true, prev)
	return nil
}
```

- [ ] **Step 5: 实现 commands.go**

```go
package core

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"leycode-daemon/internal/state"
	"leycode-daemon/internal/stdio"
)

func errOf(code, msg string) *stdio.Error { return &stdio.Error{Code: code, Message: msg} }

func (c *Core) Dispatch(cmd string, raw json.RawMessage) (any, *stdio.Error) {
	start := time.Now()
	data, herr := c.dispatch(cmd, raw)
	if herr != nil {
		c.log.Warn("命令失败", "cmd", cmd, "code", herr.Code, "message", herr.Message, "ms", time.Since(start).Milliseconds())
	} else {
		c.log.Info("命令完成", "cmd", cmd, "ms", time.Since(start).Milliseconds())
	}
	return data, herr
}

func (c *Core) dispatch(cmd string, raw json.RawMessage) (any, *stdio.Error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	switch cmd {
	case "status":
		return c.snapshotLocked(), nil
	case "adopt_device":
		return c.cmdAdopt(raw)
	case "list_groups":
		return c.cmdListGroups()
	case "list_profiles":
		return c.cmdListProfiles()
	case "set_group":
		return c.cmdSetGroup(raw)
	case "enable_binding":
		return c.cmdEnableBinding(raw)
	case "commit_binding_paths":
		return c.cmdCommitBindingPaths(raw)
	case "cancel_binding", "disable_binding":
		return c.cmdRemoveBinding(raw, cmd)
	case "set_project_paths":
		return c.cmdSetProjectPaths(raw)
	case "set_sync":
		return c.cmdSetSync(raw)
	case "apply_now":
		return c.cmdApplyNow(raw)
	case "confirm_initial_apply":
		return c.cmdConfirmInitialApply()
	case "logout":
		return c.cmdLogout()
	default:
		return nil, errOf("UNKNOWN_CMD", "未知命令 "+cmd)
	}
}

func (c *Core) requireLoggedInLocked() *stdio.Error {
	if c.api == nil || c.st.Get().DeviceToken == "" {
		return errOf("NOT_LOGGED_IN", "设备尚未登记")
	}
	return nil
}

func ctx30() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 30*time.Second)
}

func (c *Core) cmdAdopt(raw json.RawMessage) (any, *stdio.Error) {
	var a struct {
		ServerURL   string `json:"serverUrl"`
		DeviceID    string `json:"deviceId"`
		DeviceToken string `json:"deviceToken"`
		SyncEnabled bool   `json:"syncEnabled"`
		Group       struct {
			ID   int64  `json:"id"`
			Slug string `json:"slug"`
			Name string `json:"name"`
		} `json:"group"`
		Account struct {
			DisplayName string `json:"displayName"`
			Email       string `json:"email"`
		} `json:"account"`
	}
	if err := json.Unmarshal(raw, &a); err != nil || a.ServerURL == "" || a.DeviceToken == "" || a.DeviceID == "" {
		return nil, errOf("BAD_ARGS", "adopt_device 参数不完整")
	}
	if err := c.st.Update(func(s *state.State) {
		s.ServerURL = a.ServerURL
		s.DeviceID = a.DeviceID
		s.DeviceToken = a.DeviceToken
		s.SyncEnabled = a.SyncEnabled
		s.InitialApplyConfirmed = false
		s.Account = &state.Account{DisplayName: a.Account.DisplayName, Email: a.Account.Email}
		s.Group = &state.Group{ID: a.Group.ID, Slug: a.Group.Slug, Name: a.Group.Name}
	}); err != nil {
		return nil, errOf("STATE_WRITE_FAILED", err.Error())
	}
	c.rebuildAPI(a.ServerURL)
	c.authInvalid, c.configAvailable, c.lastError = false, false, ""
	c.log.Info("已接管设备令牌", "deviceId", a.DeviceID, "group", a.Group.Slug, "tokenLen", len(a.DeviceToken))
	// 幂等复用设备行场景：恢复服务端已有绑定（尽力而为）
	ctx, cancel := ctx30()
	defer cancel()
	if profiles, err := c.api.ListProfiles(ctx); err == nil {
		c.st.Update(func(s *state.State) {
			s.Bindings = nil
			for _, p := range profiles {
				if p.Bound {
					s.Bindings = append(s.Bindings, state.Binding{ProfileID: p.ID, Tool: "claude", Name: p.Name, Slug: p.Slug})
				}
			}
		})
	} else {
		c.log.Warn("恢复既有绑定失败（不阻塞）", "err", err.Error())
	}
	if c.waker != nil {
		c.waker.Wake()
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdListGroups() (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	ctx, cancel := ctx30()
	defer cancel()
	groups, err := c.api.ListGroups(ctx)
	if err != nil {
		return nil, errOf("HUB_ERROR", err.Error())
	}
	return map[string]any{"groups": groups}, nil
}

func (c *Core) cmdListProfiles() (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	ctx, cancel := ctx30()
	defer cancel()
	profiles, err := c.api.ListProfiles(ctx)
	if err != nil {
		return nil, errOf("HUB_ERROR", err.Error())
	}
	return map[string]any{"profiles": profiles}, nil
}

func (c *Core) cmdSetGroup(raw json.RawMessage) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	var a struct {
		GroupID int64 `json:"groupId"`
	}
	if json.Unmarshal(raw, &a) != nil || a.GroupID <= 0 {
		return nil, errOf("BAD_ARGS", "缺少 groupId")
	}
	ctx, cancel := ctx30()
	defer cancel()
	g, err := c.api.SetGroup(ctx, a.GroupID)
	if err != nil {
		return nil, errOf("HUB_ERROR", err.Error())
	}
	c.st.Update(func(s *state.State) {
		s.Group = &state.Group{ID: g.ID, Slug: g.Slug, Name: g.Name}
		s.Bindings = nil
		s.LastApply.Groups = map[string]state.RegionApplied{}
		s.PendingScopes = map[string][]string{}
		s.ProfileProjects = map[string][]state.Project{}
		s.LastSeenEtag = "" // 组变 → 复合 ETag 锚点失效，下一轮取全量
	})
	c.mapping = map[int64]bool{}
	c.configAvailable = false
	c.log.Info("已切换归属组（服务端已清空全部绑定）", "groupId", g.ID, "slug", g.Slug)
	if c.waker != nil {
		c.waker.Wake()
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdEnableBinding(raw json.RawMessage) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	var a struct {
		ProfileID int64 `json:"profileId"`
	}
	if json.Unmarshal(raw, &a) != nil || a.ProfileID <= 0 {
		return nil, errOf("BAD_ARGS", "缺少 profileId")
	}
	ctx, cancel := ctx30()
	defer cancel()
	bindings, err := c.api.AddBinding(ctx, a.ProfileID)
	if err != nil {
		return nil, errOf("HUB_ERROR", err.Error())
	}
	c.st.Update(func(s *state.State) {
		s.Bindings = nil
		for _, b := range bindings {
			s.Bindings = append(s.Bindings, state.Binding{ProfileID: b.ProfileID, Tool: b.Tool, Name: b.ProfileName, Slug: b.ProfileSlug})
		}
	})
	c.mapping[a.ProfileID] = true
	// 强制拉一次 config 抓项目清单（check：不取 token、不落盘）
	resp, _, err := c.api.Config(ctx, hubapiConfigCheckForce())
	name, slug := "", ""
	for _, b := range bindings {
		if b.ProfileID == a.ProfileID {
			name, slug = b.ProfileName, b.ProfileSlug
		}
	}
	projects := []SnapProject{} // 非 nil：JSON 序列化须为 []，TS 侧按数组消费
	paused := true
	if err != nil {
		c.log.Warn("抓取项目清单失败", "profileId", a.ProfileID, "err", err.Error())
	} else {
		c.ingestLocked(resp)
		for _, g := range resp.Groups {
			if g.ProfileID == a.ProfileID {
				paused = false
				for _, p := range g.Projects {
					projects = append(projects, SnapProject{Slug: p.Slug, Name: p.Name, TargetHint: p.TargetHint, Enabled: p.Enabled})
				}
			}
		}
	}
	c.emitStateLocked()
	return map[string]any{"profileId": a.ProfileID, "name": name, "slug": slug,
		"projects": projects, "distributionPaused": paused}, nil
}

func (c *Core) validatePathsLocked(pid int64, slug string, paths []string) *stdio.Error {
	if len(paths) == 0 {
		return errOf("PATHS_REQUIRED", "每个启用项目必须映射至少 1 个文件夹")
	}
	st := c.st.Get()
	seen := map[string]bool{}
	for _, p := range paths {
		if !strings.HasPrefix(p, "/") {
			return errOf("PATH_NOT_WSL", "必须是 WSL 侧绝对路径（/home/... 或 /mnt/...）: "+p)
		}
		if seen[p] {
			return errOf("PATH_DUPLICATE", "重复的文件夹: "+p)
		}
		seen[p] = true
		selfKey := state.PathKey(pid, slug)
		for key, existing := range st.ProjectPaths {
			if key == selfKey {
				continue
			}
			for _, e := range existing {
				if e == p {
					return errOf("PATH_TAKEN", "文件夹已归属其他配置集×项目（"+key+"）: "+p)
				}
			}
		}
	}
	return nil
}

func (c *Core) cmdCommitBindingPaths(raw json.RawMessage) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	var a struct {
		ProfileID    int64               `json:"profileId"`
		ProjectPaths map[string][]string `json:"projectPaths"`
	}
	if json.Unmarshal(raw, &a) != nil || a.ProfileID <= 0 {
		return nil, errOf("BAD_ARGS", "参数不完整")
	}
	st := c.st.Get()
	bound := false
	for _, b := range st.Bindings {
		if b.ProfileID == a.ProfileID {
			bound = true
		}
	}
	if !bound {
		return nil, errOf("NOT_BOUND", "该配置集未启用")
	}
	for _, p := range st.ProfileProjects[pidKey(a.ProfileID)] {
		if !p.Enabled {
			continue
		}
		if e := c.validatePathsLocked(a.ProfileID, p.Slug, a.ProjectPaths[p.Slug]); e != nil {
			return nil, e
		}
	}
	c.st.Update(func(s *state.State) {
		for slug, paths := range a.ProjectPaths {
			s.ProjectPaths[state.PathKey(a.ProfileID, slug)] = paths
		}
	})
	delete(c.mapping, a.ProfileID)
	st = c.st.Get()
	if st.SyncEnabled && st.InitialApplyConfirmed {
		if err := c.forceApplyLocked(&a.ProfileID); err != nil {
			c.log.Warn("启用后立即落盘失败", "err", err.Error())
		}
	} else if !c.configAvailable {
		c.configAvailable = true
		c.emit("config_available", map[string]any{})
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdRemoveBinding(raw json.RawMessage, cmd string) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	var a struct {
		ProfileID int64 `json:"profileId"`
	}
	if json.Unmarshal(raw, &a) != nil || a.ProfileID <= 0 {
		return nil, errOf("BAD_ARGS", "缺少 profileId")
	}
	ctx, cancel := ctx30()
	defer cancel()
	bindings, err := c.api.RemoveBinding(ctx, a.ProfileID)
	if err != nil {
		return nil, errOf("HUB_ERROR", err.Error())
	}
	c.st.Update(func(s *state.State) {
		s.Bindings = nil
		for _, b := range bindings {
			s.Bindings = append(s.Bindings, state.Binding{ProfileID: b.ProfileID, Tool: b.Tool, Name: b.ProfileName, Slug: b.ProfileSlug})
		}
		delete(s.LastApply.Groups, pidKey(a.ProfileID))
		delete(s.PendingScopes, pidKey(a.ProfileID))
		delete(s.ProfileProjects, pidKey(a.ProfileID))
	})
	delete(c.mapping, a.ProfileID)
	c.log.Info("绑定已移除（本地文件保留）", "cmd", cmd, "profileId", a.ProfileID)
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdSetProjectPaths(raw json.RawMessage) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	var a struct {
		ProfileID int64    `json:"profileId"`
		Slug      string   `json:"slug"`
		Paths     []string `json:"paths"`
	}
	if json.Unmarshal(raw, &a) != nil || a.ProfileID <= 0 || a.Slug == "" {
		return nil, errOf("BAD_ARGS", "参数不完整")
	}
	if e := c.validatePathsLocked(a.ProfileID, a.Slug, a.Paths); e != nil {
		return nil, e
	}
	st := c.st.Get()
	old := st.ProjectPaths[state.PathKey(a.ProfileID, a.Slug)]
	oldSet := map[string]bool{}
	for _, p := range old {
		oldSet[p] = true
	}
	added := false
	for _, p := range a.Paths {
		if !oldSet[p] {
			added = true
		}
	}
	wasPending := false
	for _, s := range st.PendingScopes[pidKey(a.ProfileID)] {
		if s == a.Slug {
			wasPending = true
		}
	}
	c.st.Update(func(s *state.State) {
		s.ProjectPaths[state.PathKey(a.ProfileID, a.Slug)] = a.Paths
	})
	if added || wasPending {
		st = c.st.Get()
		if st.SyncEnabled && st.InitialApplyConfirmed {
			if err := c.forceApplyLocked(&a.ProfileID); err != nil {
				c.log.Warn("补落失败", "err", err.Error())
			}
		} else if !c.configAvailable {
			c.configAvailable = true
			c.emit("config_available", map[string]any{})
		}
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdSetSync(raw json.RawMessage) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	var a struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.Unmarshal(raw, &a); err != nil {
		return nil, errOf("BAD_ARGS", "缺少 enabled")
	}
	ctx, cancel := ctx30()
	defer cancel()
	if err := c.api.SetSync(ctx, a.Enabled); err != nil {
		return nil, errOf("HUB_ERROR", err.Error())
	}
	c.st.Update(func(s *state.State) { s.SyncEnabled = a.Enabled })
	st := c.st.Get()
	if a.Enabled && c.configAvailable && st.InitialApplyConfirmed {
		if err := c.forceApplyLocked(nil); err != nil {
			c.log.Warn("开关开启后补落失败", "err", err.Error())
		}
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdApplyNow(raw json.RawMessage) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	if !c.st.Get().InitialApplyConfirmed {
		return nil, errOf("NOT_CONFIRMED", "请先确认应用初始配置")
	}
	var a struct {
		ProfileID *int64 `json:"profileId"`
	}
	json.Unmarshal(raw, &a)
	if err := c.forceApplyLocked(a.ProfileID); err != nil {
		return nil, errOf("APPLY_FAILED", err.Error())
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdConfirmInitialApply() (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	c.st.Update(func(s *state.State) { s.InitialApplyConfirmed = true })
	if err := c.forceApplyLocked(nil); err != nil {
		c.log.Warn("首次落盘失败", "err", err.Error())
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdLogout() (any, *stdio.Error) {
	c.st.Update(func(s *state.State) {
		s.DeviceID = ""
		s.DeviceToken = ""
		s.Account = nil
		s.Group = nil
		s.Bindings = nil
		s.LastApply = state.LastApply{Groups: map[string]state.RegionApplied{}}
		s.PendingScopes = map[string][]string{}
		s.ProfileProjects = map[string][]state.Project{}
		s.LastSeenEtag = ""
		// 保留 server_url 与 project_paths
	})
	c.authInvalid, c.configAvailable, c.offline = false, false, false
	c.lastError = ""
	c.mapping = map[int64]bool{}
	c.failedFolders = map[string]string{}
	c.log.Info("已退出登录，daemon 转空闲态保活")
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}
```

另加 core.go 底部一个小助手（`enable_binding` 用）：

```go
func hubapiConfigCheckForce() hubapi.ConfigQuery {
	return hubapi.ConfigQuery{Wait: 0, Intent: "check", Force: true}
}
```

- [ ] **Step 6: 跑 core 测试通过**

Run: `cd daemon && go test ./internal/core/`
Expected: PASS（7 个用例）

- [ ] **Step 7: main.go 接线**

替换 `daemon/cmd/leycode-daemon/main.go` 中 `--stdio` 分支的占位为：

```go
	stateDir := leycodeDir()
	// 单实例守卫（探针实测 2026-07-06：kill wsl.exe 不会连带终止 WSL 内进程，
	// main 崩溃可能留下孤儿 daemon——flock 保证同一时刻只有一个实例存活；
	// 壳侧 DaemonClient 的 beforeSpawn pkill 是另一道防护）
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		log.Error("创建状态目录失败", "err", err.Error())
		os.Exit(1)
	}
	lock, err := os.OpenFile(filepath.Join(stateDir, "daemon.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		log.Error("打开锁文件失败", "err", err.Error())
		os.Exit(1)
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		log.Error("已有 leycode-daemon 实例在运行，本进程退出")
		fmt.Fprintln(os.Stderr, "another leycode-daemon instance is running")
		os.Exit(3)
	}
	st, err := state.Open(stateDir)
	if err != nil {
		log.Error("state 初始化失败", "err", err.Error())
		os.Exit(1)
	}
	homeDir := os.Getenv("LEYCODE_HOME_DIR")
	if homeDir == "" {
		homeDir, err = os.UserHomeDir()
		if err != nil {
			log.Error("无法确定 home 目录", "err", err.Error())
			os.Exit(1)
		}
	}
	var srv *stdio.Server
	c := core.New(log, st, version, homeDir, func(event string, payload map[string]any) {
		srv.Emit(event, payload)
	})
	srv = stdio.New(os.Stdin, os.Stdout, c.Dispatch, log)
	p := poller.New(c.APIClient, c, log)
	c.SetWaker(p)
	go p.Run()
	if err := srv.Run(); err != nil {
		log.Error("stdio 服务异常退出", "err", err.Error())
	}
	p.Stop()
	log.Info("daemon 退出", "version", version)
```

对应 import 增加 `"syscall"`、`"leycode-daemon/internal/core"`、`"leycode-daemon/internal/poller"`、`"leycode-daemon/internal/state"`、`"leycode-daemon/internal/stdio"`（`fmt`/`os`/`path/filepath` 已有），并删除「stdio 模式尚未接线」两行。`syscall.Flock` 在 linux 与 darwin 均可用，macOS 上测试不受影响。

- [ ] **Step 8: 全量测试 + 手动冒烟**

Run: `cd daemon && go build ./... && go test ./...`
Expected: 全部 PASS

Run: `cd daemon && printf '{"id":1,"cmd":"status"}\n' | LEYCODE_DIR=/tmp/leytest go run ./cmd/leycode-daemon --stdio`
Expected: 输出一行 `{"id":1,"ok":true,"data":{...,"loggedIn":false,...}}` 后随 EOF 退出；`/tmp/leytest/logs/` 有当日日志。

- [ ] **Step 9: Commit**

```bash
git add daemon/
git commit -m "feat(daemon): core 状态机与全命令集接线（adopt/绑定三段式/开关/立即应用/登出）"
```

---

### Task D11: 端到端集成测试 + 交叉编译冒烟

**Files:**
- Test: `daemon/internal/core/integration_test.go`

**Interfaces:**
- Consumes: 全部内部包（真实 stdio Server + Core + Poller + httptest 假中台）。
- Produces: 无新接口；交付回归安全网。

**场景（单测试文件，顺序推进的一个长流程）**：
1. 假中台：`/api/device/settings`（`longPollWait:0`）、`/api/device/config`（可变脚本状态 + ifNoneMatch 命中即 304）、`/api/device/apply/ack`、`/api/device/audit`（记录）、`/api/device/me/profiles`、`/api/device/binding`（增删维护 bound 状态）。base 载荷 = settings.json（含物化 env 占位符）+ 1 个 rules 文件，checksum 用 `canon.BaseChecksum` 现算；`intent=apply` 时附 `newapiToken:"sk-e2e"`。
2. 经 `io.Pipe` 对接真实 `stdio.Server`；测试侧 goroutine 收集输出行（响应按 id 路由、事件入 channel）。poller `BackoffBase=MinCycle=1ms`。
3. 步骤断言：
   a. `adopt_device`（syncEnabled=true）→ 收到 `config_available` 事件（未确认前 intent=check，不落盘），home 无 `.claude`。
   b. `confirm_initial_apply` → home 出现 `.claude/settings.json`（内容含 `sk-e2e`、权限 0600）；假中台收到 base 区 ack `changed`；快照 `lastApply.base.checksum` 就位。
   c. `enable_binding {11}` → 返回项目 `pay`；`commit_binding_paths`（映射 tmp 文件夹）→ 文件夹出现 `.claude/settings.json` 与 manifest；group ack `changed` 且带 `profileId:11`。
   d. 假中台把 group 载荷换成「新增未映射项目 api」的新 revision → 下一轮 apply 轮询 → ack `partial` + `pendingScopes:["api"]`；快照 `pendingScopes["11"]==["api"]`。
   e. `set_project_paths {11, "api", [tmp2]}` → 补落：tmp2 出现文件；ack `changed`；pending 清空。
   f. 全程无 token 值出现在日志文件内容中（读取测试日志文件断言不含 `sk-e2e` 与 `ldk_`——core 用真实 logging.Open 写 tmpdir）。

- [ ] **Step 1: 写集成测试**

`daemon/internal/core/integration_test.go`（完整用例，含假中台、载荷构造与 stdio 驱动三段基建）：

```go
package core

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"leycode-daemon/internal/canon"
	"leycode-daemon/internal/hubapi"
	"leycode-daemon/internal/logging"
	"leycode-daemon/internal/poller"
	"leycode-daemon/internal/state"
	"leycode-daemon/internal/stdio"
)

// ---- 假中台 ----

type hubState struct {
	mu       sync.Mutex
	cfg      hubapi.ConfigResponse
	token    string // intent=apply 时注入 base 区
	acks     []hubapi.AckBody
	audits   []hubapi.AuditBody
	bound    map[int64]bool
	profiles []hubapi.ProfileOption
}

func (h *hubState) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/device/settings", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", "s1")
		io.WriteString(w, `{"clientSettings":{"longPollWait":0,"etagEnabled":true,"failureRollback":true}}`)
	})
	mux.HandleFunc("/api/device/config", func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		defer h.mu.Unlock()
		if inm := r.URL.Query().Get("ifNoneMatch"); inm != "" && r.URL.Query().Get("force") != "1" && inm == h.cfg.Etag {
			w.WriteHeader(304)
			return
		}
		resp := h.cfg
		if r.URL.Query().Get("intent") == "apply" && resp.Base != nil {
			b := *resp.Base
			b.NewapiToken = h.token
			resp.Base = &b
		}
		json.NewEncoder(w).Encode(resp)
	})
	mux.HandleFunc("/api/device/apply/ack", func(w http.ResponseWriter, r *http.Request) {
		var a hubapi.AckBody
		json.NewDecoder(r.Body).Decode(&a)
		h.mu.Lock()
		h.acks = append(h.acks, a)
		h.mu.Unlock()
		io.WriteString(w, `{"ok":true}`)
	})
	mux.HandleFunc("/api/device/audit", func(w http.ResponseWriter, r *http.Request) {
		var a hubapi.AuditBody
		json.NewDecoder(r.Body).Decode(&a)
		h.mu.Lock()
		h.audits = append(h.audits, a)
		h.mu.Unlock()
		io.WriteString(w, `{"ok":true}`)
	})
	mux.HandleFunc("/api/device/me/profiles", func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		defer h.mu.Unlock()
		ps := make([]hubapi.ProfileOption, len(h.profiles))
		copy(ps, h.profiles)
		for i := range ps {
			ps[i].Bound = h.bound[ps[i].ID]
		}
		json.NewEncoder(w).Encode(map[string]any{"profiles": ps})
	})
	mux.HandleFunc("/api/device/binding", func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		defer h.mu.Unlock()
		if r.Method == http.MethodPost {
			var b struct {
				ProfileID int64 `json:"profileId"`
			}
			json.NewDecoder(r.Body).Decode(&b)
			h.bound[b.ProfileID] = true
		} else {
			var pid int64
			fmt.Sscan(r.URL.Query().Get("profileId"), &pid)
			delete(h.bound, pid)
		}
		var dtos []map[string]any
		for _, p := range h.profiles {
			if h.bound[p.ID] {
				dtos = append(dtos, map[string]any{"tool": "claude", "profileId": p.ID,
					"profileName": p.Name, "profileSlug": p.Slug, "appliedChecksum": nil,
					"pendingScopes": []string{}, "boundAt": "2026-07-05T00:00:00Z"})
			}
		}
		json.NewEncoder(w).Encode(map[string]any{"bindings": dtos})
	})
	return mux
}

// ---- 载荷构造 ----

func baseCfg(t *testing.T) (*hubapi.ConfigBase, string) {
	t.Helper()
	settings := "{\n  \"env\": {\n    \"ANTHROPIC_BASE_URL\": \"https://x/v1\",\n    \"ANTHROPIC_AUTH_TOKEN\": \"${LEYCODE_TOKEN}\"\n  }\n}\n"
	files := []hubapi.ConfigFile{
		{Scope: "global", Path: ".claude/settings.json", Content: settings},
		{Scope: "global", Path: ".claude/rules/leycode/org.md", Content: "org rules\n"},
	}
	var cf []canon.File
	for _, f := range files {
		cf = append(cf, canon.File{Scope: f.Scope, Path: f.Path, Content: f.Content, Executable: f.Executable})
	}
	ck := canon.BaseChecksum("https://x/v1", "${LEYCODE_TOKEN}", cf)
	return &hubapi.ConfigBase{RevisionID: 42, Checksum: ck, Files: files}, ck
}

func groupCfg(t *testing.T, rev int64, slugs ...string) (hubapi.ConfigGroup, string) {
	t.Helper()
	var files []hubapi.ConfigFile
	var projects []hubapi.ConfigProject
	var cps []canon.Project
	for _, s := range slugs {
		files = append(files, hubapi.ConfigFile{Scope: s, Path: ".claude/settings.json", Content: "{}\n"})
		projects = append(projects, hubapi.ConfigProject{Slug: s, Name: s, Enabled: true})
		cps = append(cps, canon.Project{Slug: s, Name: s})
	}
	var cf []canon.File
	for _, f := range files {
		cf = append(cf, canon.File{Scope: f.Scope, Path: f.Path, Content: f.Content, Executable: f.Executable})
	}
	ck := canon.GroupChecksum(cf, cps)
	return hubapi.ConfigGroup{ProfileID: 11, RevisionID: rev, Checksum: ck, Files: files, Projects: projects}, ck
}

// ---- stdio 测试驱动 ----

type driver struct {
	t      *testing.T
	in     io.WriteCloser
	mu     sync.Mutex
	nextID int64
	resps  map[int64]chan map[string]any
	events chan map[string]any
}

func newDriver(t *testing.T, in io.WriteCloser, out io.Reader) *driver {
	d := &driver{t: t, in: in, resps: map[int64]chan map[string]any{}, events: make(chan map[string]any, 256)}
	go func() {
		sc := bufio.NewScanner(out)
		sc.Buffer(make([]byte, 0, 64*1024), 8<<20)
		for sc.Scan() {
			var m map[string]any
			if json.Unmarshal(sc.Bytes(), &m) != nil {
				continue
			}
			if id, ok := m["id"].(float64); ok {
				d.mu.Lock()
				ch := d.resps[int64(id)]
				d.mu.Unlock()
				if ch != nil {
					ch <- m
				}
			} else if _, ok := m["event"]; ok {
				d.events <- m
			}
		}
	}()
	return d
}

func (d *driver) call(cmd string, args map[string]any) map[string]any {
	d.t.Helper()
	d.mu.Lock()
	d.nextID++
	id := d.nextID
	ch := make(chan map[string]any, 1)
	d.resps[id] = ch
	d.mu.Unlock()
	if args == nil {
		args = map[string]any{}
	}
	args["id"] = id
	args["cmd"] = cmd
	b, _ := json.Marshal(args)
	d.in.Write(append(b, '\n'))
	select {
	case m := <-ch:
		if m["ok"] != true {
			d.t.Fatalf("%s 失败: %v", cmd, m["error"])
		}
		b, _ := json.Marshal(m["data"])
		var data map[string]any
		json.Unmarshal(b, &data)
		return data
	case <-time.After(10 * time.Second):
		d.t.Fatalf("%s 响应超时", cmd)
		return nil
	}
}

func (d *driver) awaitEvent(name string, timeout time.Duration) map[string]any {
	d.t.Helper()
	deadline := time.After(timeout)
	for {
		select {
		case ev := <-d.events:
			if ev["event"] == name {
				return ev
			}
		case <-deadline:
			d.t.Fatalf("等待事件 %s 超时", name)
			return nil
		}
	}
}

func (d *driver) awaitApplyResult(region string, result string, timeout time.Duration) map[string]any {
	d.t.Helper()
	deadline := time.After(timeout)
	for {
		select {
		case ev := <-d.events:
			if ev["event"] == "apply_result" && ev["region"] == region && ev["result"] == result {
				return ev
			}
		case <-deadline:
			d.t.Fatalf("等待 apply_result(%s,%s) 超时", region, result)
			return nil
		}
	}
}

func TestEndToEnd(t *testing.T) {
	home := t.TempDir()
	logDir := t.TempDir()
	log, closeLog, err := logging.Open(logDir, -4) // debug
	if err != nil {
		t.Fatal(err)
	}
	defer closeLog()

	hub := &hubState{token: "sk-e2e", bound: map[int64]bool{},
		profiles: []hubapi.ProfileOption{{ID: 11, Name: "支付组", Slug: "pay", UpdatedAt: "2026-07-05T00:00:00Z", DistributionEnabled: true}}}
	base, baseCk := baseCfg(t)
	hub.cfg = hubapi.ConfigResponse{Base: base, Groups: []hubapi.ConfigGroup{}, Etag: "base:" + baseCk}
	srv := httptest.NewServer(hub.handler())
	defer srv.Close()

	st, _ := state.Open(t.TempDir())
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	var stdioSrv *stdio.Server
	c := New(log, st, "e2e", home, func(event string, payload map[string]any) { stdioSrv.Emit(event, payload) })
	stdioSrv = stdio.New(inR, outW, c.Dispatch, log)
	p := poller.New(c.APIClient, c, log)
	p.BackoffBase, p.MinCycle = time.Millisecond, time.Millisecond
	c.SetWaker(p)
	go p.Run()
	defer p.Stop()
	go stdioSrv.Run()
	d := newDriver(t, inW, outR)

	// a) adopt（sync on，未确认 → check → config_available）
	d.call("adopt_device", map[string]any{"serverUrl": srv.URL, "deviceId": "dev-e2e",
		"deviceToken": "ldk_e2e", "syncEnabled": true,
		"group":   map[string]any{"id": 3, "slug": "backend", "name": "后端"},
		"account": map[string]any{"displayName": "张三", "email": "z@x.com"}})
	d.awaitEvent("config_available", 5*time.Second)
	if _, err := os.Stat(filepath.Join(home, ".claude")); !os.IsNotExist(err) {
		t.Fatal("确认前不得落盘")
	}

	// b) 首次确认 → base 落盘 + ack changed
	d.call("confirm_initial_apply", nil)
	got, err := os.ReadFile(filepath.Join(home, ".claude/settings.json"))
	if err != nil || !strings.Contains(string(got), "sk-e2e") {
		t.Fatalf("home settings 未落盘或未替换 token: %v %s", err, got)
	}
	fi, _ := os.Stat(filepath.Join(home, ".claude/settings.json"))
	if fi.Mode().Perm() != 0o600 {
		t.Fatal("home settings 应 0600")
	}
	hub.mu.Lock()
	if len(hub.acks) == 0 || hub.acks[0].Region != "base" || hub.acks[0].Result != "changed" {
		t.Fatalf("base ack 缺失: %+v", hub.acks)
	}
	hub.mu.Unlock()

	// c) 启用配置集 + 提交映射 → group 落盘
	repo := t.TempDir()
	g, gck := groupCfg(t, 57, "pay")
	hub.mu.Lock()
	hub.cfg.Groups = []hubapi.ConfigGroup{g}
	hub.cfg.Etag = "base:" + baseCk + "|g11:" + gck
	hub.mu.Unlock()
	res := d.call("enable_binding", map[string]any{"profileId": 11})
	if res["distributionPaused"] == true {
		t.Fatalf("不应暂停: %v", res)
	}
	d.call("commit_binding_paths", map[string]any{"profileId": 11,
		"projectPaths": map[string]any{"pay": []string{repo}}})
	d.awaitApplyResult("group", "changed", 5*time.Second)
	if _, err := os.Stat(filepath.Join(repo, ".claude/leycode-manifest.json")); err != nil {
		t.Fatal("项目文件夹未落盘")
	}

	// d) 新 revision 增未映射项目 api → partial
	g2, g2ck := groupCfg(t, 58, "pay", "api")
	hub.mu.Lock()
	hub.cfg.Groups = []hubapi.ConfigGroup{g2}
	hub.cfg.Etag = "base:" + baseCk + "|g11:" + g2ck
	hub.mu.Unlock()
	ev := d.awaitApplyResult("group", "partial", 5*time.Second)
	if !strings.Contains(ev["detail"].(string), "api") {
		t.Fatalf("partial 详情应含 api: %v", ev)
	}

	// e) 补选文件夹 → 补落 changed
	repo2 := t.TempDir()
	snap := d.call("set_project_paths", map[string]any{"profileId": 11, "slug": "api", "paths": []string{repo2}})
	if _, err := os.Stat(filepath.Join(repo2, ".claude/settings.json")); err != nil {
		t.Fatal("补落未写入")
	}
	if ps, ok := snap["pendingScopes"].(map[string]any)["11"]; ok && ps != nil {
		if arr := ps.([]any); len(arr) != 0 {
			t.Fatalf("pending 应清空: %v", arr)
		}
	}

	// f) 日志不得含 token 值
	inW.Close() // EOF → stdio 退出
	time.Sleep(100 * time.Millisecond)
	entries, _ := os.ReadDir(logDir)
	for _, e := range entries {
		b, _ := os.ReadFile(filepath.Join(logDir, e.Name()))
		if strings.Contains(string(b), "sk-e2e") || strings.Contains(string(b), "ldk_e2e") {
			t.Fatal("日志中出现 token 明文")
		}
	}
}
```

- [ ] **Step 2: 跑集成测试**

Run: `cd daemon && go test ./internal/core/ -run TestEndToEnd -v -timeout 120s`
Expected: PASS。若失败，逐事件核对 driver 收到的序列（`-v` 下打印），常见问题是 poller 与 forceApply 竞争导致重复 apply——重复 apply 是幂等的、断言应只依赖「至少一次」语义（awaitApplyResult 按条件匹配，天然容忍）。

- [ ] **Step 3: 全量回归 + vet + 交叉编译冒烟**

Run: `cd daemon && go vet ./... && go test ./... && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -o /tmp/leycode-daemon-linux-x64 ./cmd/leycode-daemon && file /tmp/leycode-daemon-linux-x64`
Expected: vet/test 全过；file 输出含 `ELF 64-bit LSB executable, x86-64, statically linked`。

- [ ] **Step 4: Commit**

```bash
git add daemon/
git commit -m "test(daemon): 端到端集成测试（登记→首次确认→绑定→partial→补落）+ 交叉编译冒烟"
```

---

## Self-check 提示（执行完全部任务后）

- `go test ./...` 全绿、`go vet ./...` 干净、linux/amd64 交叉编译成功。
- 手动核对：stdio 协议字段与本 plan 附录 A 一致（壳侧 Task S2 的 TS 类型以同一附录为准）。
- 日志抽查：`LEYCODE_DIR=/tmp/x go run ./cmd/leycode-daemon --stdio` 走一遍 status，确认日志含命令进出记录且无任何 token 值。
