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
