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
