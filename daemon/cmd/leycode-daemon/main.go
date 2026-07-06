package main

import (
	"flag"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"

	"leycode-daemon/internal/logging"
)

// version 由构建注入：-ldflags "-X main.version=x.y.z"
var version = "dev"

func leycodeDir() string {
	if d := os.Getenv("LEYCODE_DIR"); d != "" {
		return d
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".leycode"
	}
	return filepath.Join(home, ".leycode")
}

func main() {
	showVersion := flag.Bool("version", false, "打印版本后退出")
	stdio := flag.Bool("stdio", false, "以 stdio JSON-lines 模式运行（由托盘拉起）")
	logLevel := flag.String("log-level", "info", "日志级别: debug|info|warn|error")
	flag.Parse()

	if *showVersion {
		fmt.Printf("leycode-daemon %s\n", version)
		return
	}
	if !*stdio {
		fmt.Fprintln(os.Stderr, "用法: leycode-daemon --stdio（或 --version）")
		os.Exit(2)
	}

	var lvl slog.Level
	if err := lvl.UnmarshalText([]byte(*logLevel)); err != nil {
		lvl = slog.LevelInfo
	}
	log, closeLog, err := logging.Open(filepath.Join(leycodeDir(), "logs"), lvl)
	if err != nil {
		fmt.Fprintf(os.Stderr, "日志初始化失败: %v\n", err)
		os.Exit(1)
	}
	defer closeLog()
	log.Info("daemon 启动", "version", version, "pid", os.Getpid())
	// Task D10 在此接入 core + stdio server
	fmt.Fprintln(os.Stderr, "stdio 模式尚未接线（Task D10）")
	os.Exit(1)
}
