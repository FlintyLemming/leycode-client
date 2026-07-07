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
	annEtag     string
	annPayloads []string // 收到的公告 etag 序列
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
func (f *fakeHooks) AnnouncementsEtag() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.annEtag
}
func (f *fakeHooks) OnAnnouncements(resp *hubapi.AnnouncementsResponse) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.annPayloads = append(f.annPayloads, resp.Etag)
	f.annEtag = resp.Etag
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

// 块五 D1：每轮 config 返回后（200 与 304 皆然）顺带短拉一次公告端点；集合未变时 304。
func TestAnnouncementsShortPullEachCycle(t *testing.T) {
	var mu sync.Mutex
	annHits, ann304 := 0, 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/device/settings":
			settingsHandler(w)
		case "/api/device/announcements":
			mu.Lock()
			annHits++
			mu.Unlock()
			if r.Header.Get("If-None-Match") == "a1" {
				mu.Lock()
				ann304++
				mu.Unlock()
				w.WriteHeader(304)
				return
			}
			w.Header().Set("ETag", "a1")
			io.WriteString(w, `{"etag":"a1","announcements":[]}`)
		default: // config：首轮 200，其后 304
			if r.URL.Query().Get("ifNoneMatch") == "e1" {
				w.WriteHeader(304)
				return
			}
			io.WriteString(w, `{"base":null,"basePending":true,"baseDisabled":false,"groups":[],"etag":"e1"}`)
		}
	}))
	defer srv.Close()
	h := &fakeHooks{loggedIn: true, intent: "check"}
	p := newTestPoller(t, srv.URL, h)
	go p.Run()
	defer p.Stop()
	time.Sleep(300 * time.Millisecond)
	h.mu.Lock()
	defer h.mu.Unlock()
	mu.Lock()
	defer mu.Unlock()
	if len(h.annPayloads) != 1 || h.annPayloads[0] != "a1" {
		t.Fatalf("公告应恰好一次 OnAnnouncements（后续 304）：%v", h.annPayloads)
	}
	if annHits < 2 || ann304 != annHits-1 {
		t.Fatalf("config 304 的轮次也应短拉公告并命中 304: hits=%d 304=%d", annHits, ann304)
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
