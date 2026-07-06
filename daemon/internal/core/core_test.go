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
