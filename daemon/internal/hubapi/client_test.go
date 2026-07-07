package hubapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func nopLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func TestConfigSendsAuthAndQuery(t *testing.T) {
	var gotAuth, gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"base":null,"basePending":true,"baseDisabled":false,"groups":[],"etag":"base:none"}`)
	}))
	defer srv.Close()
	c, _ := New(srv.URL, func() string { return "ldk_test" }, nopLog())
	resp, notMod, err := c.Config(context.Background(), ConfigQuery{IfNoneMatch: "base:x", Wait: 5, Intent: "check", Force: false})
	if err != nil || notMod {
		t.Fatalf("err=%v notMod=%v", err, notMod)
	}
	if gotAuth != "Bearer ldk_test" {
		t.Fatalf("Authorization 错误: %q", gotAuth)
	}
	// camelCase query 键
	for _, k := range []string{"tool=claude", "ifNoneMatch=base%3Ax", "wait=5", "intent=check", "force=0"} {
		if !strings.Contains(gotQuery, k) {
			t.Fatalf("query 缺少 %s，got %s", k, gotQuery)
		}
	}
	if !resp.BasePending {
		t.Fatal("basePending 未解出")
	}
}

func TestConfig304(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotModified)
	}))
	defer srv.Close()
	c, _ := New(srv.URL, func() string { return "ldk_t" }, nopLog())
	_, notMod, err := c.Config(context.Background(), ConfigQuery{Wait: 0, Intent: "check"})
	if err != nil || !notMod {
		t.Fatalf("304 应返回 notModified，err=%v", err)
	}
}

func TestAPIErrorAndAuthFailed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(401)
		io.WriteString(w, `{"error":"DEVICE_TOKEN_INVALID","message":"缺少设备令牌"}`)
	}))
	defer srv.Close()
	c, _ := New(srv.URL, func() string { return "" }, nopLog())
	_, _, err := c.Config(context.Background(), ConfigQuery{Intent: "check"})
	var ae *APIError
	if !errors.As(err, &ae) || ae.Code != "DEVICE_TOKEN_INVALID" || !ae.AuthFailed() {
		t.Fatalf("应解析出 APIError(401): %v", err)
	}
}

func TestAckPostsCamelCaseBody(t *testing.T) {
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewDecoder(r.Body).Decode(&body)
		io.WriteString(w, `{"ok":true}`)
	}))
	defer srv.Close()
	c, _ := New(srv.URL, func() string { return "ldk_t" }, nopLog())
	pid := int64(11)
	rev := int64(57)
	err := c.Ack(context.Background(), AckBody{
		Region: "group", Tool: "claude", ProfileID: &pid, RevisionID: &rev,
		Checksum: "abc", Result: "partial", PendingScopes: []string{"api"}, Detail: "d",
	})
	if err != nil {
		t.Fatal(err)
	}
	if body["profileId"] != float64(11) || body["revisionId"] != float64(57) || body["pendingScopes"].([]any)[0] != "api" {
		t.Fatalf("wire 键须为 camelCase: %v", body)
	}
}

func TestAnnouncementsEtag(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer ldk_t" {
			w.WriteHeader(401)
			return
		}
		if r.Header.Get("If-None-Match") == "a1" {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", "a1")
		io.WriteString(w, `{"etag":"a1","announcements":[{"id":3,"level":"critical","title":"T","body":"B","publishedAt":"2026-07-07T00:00:00.000Z","expiresAt":null}]}`)
	}))
	defer srv.Close()
	c, _ := New(srv.URL, func() string { return "ldk_t" }, nopLog())
	resp, notMod, err := c.Announcements(context.Background(), "")
	if err != nil || notMod || resp.Etag != "a1" {
		t.Fatalf("公告首取失败: %v %v", err, resp)
	}
	if len(resp.Announcements) != 1 || resp.Announcements[0].Level != "critical" || resp.Announcements[0].ExpiresAt != nil {
		t.Fatalf("公告解析错误: %+v", resp.Announcements)
	}
	_, notMod, err = c.Announcements(context.Background(), "a1")
	if err != nil || !notMod {
		t.Fatalf("带 etag 应 304: %v", err)
	}
}

func TestSettingsEtag(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") == "e1" {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", "e1")
		io.WriteString(w, `{"clientSettings":{"longPollWait":25,"etagEnabled":true,"failureRollback":true}}`)
	}))
	defer srv.Close()
	c, _ := New(srv.URL, func() string { return "ldk_t" }, nopLog())
	s, etag, notMod, err := c.Settings(context.Background(), "")
	if err != nil || notMod || etag != "e1" || s.LongPollWait != 25 {
		t.Fatalf("settings 首取失败: %v %v %v", err, etag, s)
	}
	_, _, notMod, err = c.Settings(context.Background(), "e1")
	if err != nil || !notMod {
		t.Fatalf("带 etag 应 304: %v", err)
	}
}
