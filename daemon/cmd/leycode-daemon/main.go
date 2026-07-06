package main

import (
	"flag"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"syscall"

	"leycode-daemon/internal/core"
	"leycode-daemon/internal/logging"
	"leycode-daemon/internal/poller"
	"leycode-daemon/internal/state"
	"leycode-daemon/internal/stdio"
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
	stdioMode := flag.Bool("stdio", false, "以 stdio JSON-lines 模式运行（由托盘拉起）")
	logLevel := flag.String("log-level", "info", "日志级别: debug|info|warn|error")
	flag.Parse()

	if *showVersion {
		fmt.Printf("leycode-daemon %s\n", version)
		return
	}
	if !*stdioMode {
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
}
