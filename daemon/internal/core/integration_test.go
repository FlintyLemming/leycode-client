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
