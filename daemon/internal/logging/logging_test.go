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
