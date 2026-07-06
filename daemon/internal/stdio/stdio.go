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
