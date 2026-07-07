// @vitest-environment node
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { ClaudeInstallDone } from "@shared/contract";
import type { Logger } from "./log";
import type { RunResult } from "./wsl";
import { ClaudeInstaller, claudeInstallScript, detectClaudeCli, parseClaudeCliOutput } from "./claude-cli";

const fakeLog = {
  debug() {}, info() {}, warn() {}, error() {},
  child() { return fakeLog; }, close() {},
} as unknown as Logger;

const runnerOf = (res: RunResult) => async () => res;

describe("parseClaudeCliOutput", () => {
  it("解析 path + 版本行", () => {
    const out = parseClaudeCliOutput("/home/u/.local/bin/claude\n2.0.13 (Claude Code)\n");
    expect(out).toEqual({ path: "/home/u/.local/bin/claude", version: "2.0.13" });
  });
  it("版本行缺失 → version 为空但 path 保留", () => {
    expect(parseClaudeCliOutput("/usr/local/bin/claude\n")).toEqual({ path: "/usr/local/bin/claude", version: "" });
  });
  it("版本前有 banner 行也能命中", () => {
    const out = parseClaudeCliOutput("/home/u/.local/bin/claude\nClaude Code CLI\nversion 1.2.3\n");
    expect(out.version).toBe("1.2.3");
  });
  it("path 行里的数字不会被误认成版本", () => {
    const out = parseClaudeCliOutput("/home/u/tools/1.2.3/claude\nno version here\n");
    expect(out).toEqual({ path: "/home/u/tools/1.2.3/claude", version: "" });
  });
  it("空输出", () => {
    expect(parseClaudeCliOutput("")).toEqual({ path: "", version: "" });
  });
});

describe("detectClaudeCli", () => {
  it("退出码 0 → installed + 解析字段", async () => {
    const st = await detectClaudeCli(fakeLog, runnerOf({ code: 0, stdout: "/home/u/.local/bin/claude\n2.0.13 (Claude Code)\n", stderr: "" }));
    expect(st).toEqual({ checking: false, installed: true, version: "2.0.13", path: "/home/u/.local/bin/claude", error: "" });
  });
  it("退出码 1（command -v 未命中）→ 未安装且无 error", async () => {
    const st = await detectClaudeCli(fakeLog, runnerOf({ code: 1, stdout: "", stderr: "" }));
    expect(st.installed).toBe(false);
    expect(st.error).toBe("");
  });
  it("退出码 127 同样按未安装", async () => {
    const st = await detectClaudeCli(fakeLog, runnerOf({ code: 127, stdout: "", stderr: "bash: claude: command not found" }));
    expect(st.installed).toBe(false);
    expect(st.error).toBe("");
  });
  it("退出码 -1（wsl 调用异常/超时）→ error 置位", async () => {
    const st = await detectClaudeCli(fakeLog, runnerOf({ code: -1, stdout: "", stderr: "" }));
    expect(st.installed).toBe(false);
    expect(st.error).toContain("检测失败");
  });
});

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  kill(): boolean {
    this.killed = true;
    this.emit("exit", null);
    return true;
  }
}

interface Harness {
  child: FakeChild;
  lines: Array<{ line: string; stream: string }>;
  done: Promise<ClaudeInstallDone>;
  installer: ClaudeInstaller;
  orphansKilled: () => boolean;
}

function makeInstaller(recheckInstalled: boolean, timeoutMs?: number): Harness & { spawnCalls: unknown[][] } {
  const child = new FakeChild();
  const lines: Array<{ line: string; stream: string }> = [];
  const spawnCalls: unknown[][] = [];
  let orphans = false;
  let resolveDone!: (d: ClaudeInstallDone) => void;
  const done = new Promise<ClaudeInstallDone>((r) => { resolveDone = r; });
  const installer = new ClaudeInstaller({
    log: fakeLog,
    onLine: (line, stream) => lines.push({ line, stream }),
    onDone: resolveDone,
    recheck: async () => ({ checking: false, installed: recheckInstalled, version: "2.0.13", path: "/x/claude", error: "" }),
    killOrphans: async () => { orphans = true; },
    spawnFn: ((...args: unknown[]) => { spawnCalls.push(args); return child; }) as never,
    timeoutMs,
  });
  return { child, lines, done, installer, orphansKilled: () => orphans, spawnCalls };
}

describe("claudeInstallScript（分阶段包装，防静默假死）", () => {
  it("阶段 1 用 -sS 下载 install.sh（错误可见），阶段 2 有 250MB 提示与进度 watcher", () => {
    expect(claudeInstallScript).toContain("https://claude.ai/install.sh");
    expect(claudeInstallScript).toContain("-fsS");            // curl 静默但显示错误
    expect(claudeInstallScript).toContain("1/2");
    expect(claudeInstallScript).toContain("2/2");
    expect(claudeInstallScript).toContain("250");             // 提前告知大下载
    expect(claudeInstallScript).toContain(".claude/downloads"); // watcher 盯下载目录
    expect(claudeInstallScript).toContain("du -m");           // 进度按 MB 汇报
    expect(claudeInstallScript).toContain("leycode-claude-install"); // cancel 的 pkill 锚点
  });
  it("watcher 去重且覆盖第二阶段（claude install 内存下载不落盘）", () => {
    // 实测：claude install 会把 ~250MB native build 再下载一遍且只在完成时写盘，
    // 期间零输出零文件增长——watcher 必须(1)不重复刷相同数值(2)静默期给心跳
    expect(claudeInstallScript).toContain(".local/share/claude"); // 第二阶段落盘目录也盯
    expect(claudeInstallScript).toContain("仍在执行");            // 无进度时的心跳文案
    expect(claudeInstallScript).toMatch(/last=/);                 // 数值去重
  });
});

describe("ClaudeInstaller", () => {
  it("spawn 走包装脚本、登录 shell、stdin 接 /dev/null（防交互阻塞）", () => {
    const h = makeInstaller(true);
    h.installer.start();
    const [cmd, args, opts] = h.spawnCalls[0] as [string, string[], { stdio?: unknown[] }];
    expect(cmd).toBe("wsl.exe");
    expect(args).toEqual(["-e", "bash", "-lc", claudeInstallScript]);
    expect(opts.stdio?.[0]).toBe("ignore");
  });

  it("跨 chunk 拆行 + 退出码 0 且重检命中 → success（带版本）", async () => {
    const h = makeInstaller(true);
    h.installer.start();
    h.child.stdout.emit("data", Buffer.from("hel"));
    h.child.stdout.emit("data", Buffer.from("lo\nwor"));
    h.child.stdout.emit("data", Buffer.from("ld\n"));
    h.child.emit("exit", 0);
    const done = await h.done;
    expect(h.lines).toEqual([
      { line: "hello", stream: "stdout" },
      { line: "world", stream: "stdout" },
    ]);
    expect(done.phase).toBe("success");
    expect(done.message).toContain("2.0.13");
  });

  it("exit 时残留半行也会吐出", async () => {
    const h = makeInstaller(true);
    h.installer.start();
    h.child.stdout.emit("data", Buffer.from("no newline"));
    h.child.emit("exit", 0);
    await h.done;
    expect(h.lines).toEqual([{ line: "no newline", stream: "stdout" }]);
  });

  it("stderr 标记 stream + 非零退出 + curl 缺失提示", async () => {
    const h = makeInstaller(true);
    h.installer.start();
    h.child.stderr.emit("data", Buffer.from("bash: curl: command not found\n"));
    h.child.emit("exit", 127);
    const done = await h.done;
    expect(h.lines[0]).toEqual({ line: "bash: curl: command not found", stream: "stderr" });
    expect(done.phase).toBe("failed");
    expect(done.message).toContain("curl");
  });

  it("退出码 0 但重检未装到 → failed（防 PATH 假阳性）", async () => {
    const h = makeInstaller(false);
    h.installer.start();
    h.child.emit("exit", 0);
    const done = await h.done;
    expect(done.phase).toBe("failed");
    expect(done.message).toContain("未检测到 claude");
  });

  it("cancel → kill + 清孤儿 + phase=cancelled", async () => {
    const h = makeInstaller(true);
    h.installer.start();
    await h.installer.cancel();
    const done = await h.done;
    expect(h.child.killed).toBe(true);
    expect(h.orphansKilled()).toBe(true);
    expect(done.phase).toBe("cancelled");
  });

  it("超时 → kill + failed（超时文案）", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = makeInstaller(true, 1000);
      h.installer.start();
      vi.advanceTimersByTime(1001);
      const done = await h.done;
      expect(h.child.killed).toBe(true);
      expect(done.phase).toBe("failed");
      expect(done.message).toContain("超时");
    } finally {
      vi.useRealTimers();
    }
  });
});
