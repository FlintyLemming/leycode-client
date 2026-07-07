/**
 * WSL 内 Claude CLI 的检测与安装。
 * 设计：docs/superpowers/specs/2026-07-07-claude-cli-detect-install-design.md
 * 检测/安装必须走 bash -lc（登录 shell）：install.sh 装到 ~/.local/bin，
 * PATH 由 .profile/.bashrc 注入，`wsl --exec which claude` 这类非登录 shell 找不到。
 */
import { spawn } from "node:child_process";
import { CLAUDE_INSTALL_COMMAND, type ClaudeCliStatus, type ClaudeInstallDone } from "@shared/contract";
import type { Logger } from "./log";
import { runWsl, type RunResult } from "./wsl";
import { decodeWslOutput } from "./wsl-parse";

const detectCommand = "command -v claude && claude --version";

/** 解析 `command -v claude && claude --version` 的 stdout（退出码 0 前提下）。 */
export function parseClaudeCliOutput(stdout: string): { path: string; version: string } {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  const path = lines[0]?.startsWith("/") ? lines[0] : "";
  // 版本只在 path 行之后找，避免路径里的数字误配
  const m = /\d+\.\d+\.\d+[^\s()]*/.exec(lines.slice(1).join("\n"));
  return { path, version: m ? m[0] : "" };
}

export type WslRunner = (args: string[], log: Logger, timeoutMs?: number) => Promise<RunResult>;

export async function detectClaudeCli(log: Logger, run: WslRunner = runWsl): Promise<ClaudeCliStatus> {
  const res = await run(["--exec", "bash", "-lc", detectCommand], log, 30000);
  if (res.code === -1) {
    // runWsl 把 spawn 异常/超时归一为 -1；bash 的正常非零退出码（1/127）代表未安装
    return { checking: false, installed: false, version: "", path: "", error: "Claude CLI 检测失败（wsl 调用异常或超时）" };
  }
  if (res.code !== 0) {
    return { checking: false, installed: false, version: "", path: "", error: "" };
  }
  const { path, version } = parseClaudeCliOutput(res.stdout);
  log.info("Claude CLI 已检测到", { path, version });
  return { checking: false, installed: true, version, path, error: "" };
}

export interface ClaudeInstallerOpts {
  log: Logger;
  onLine(line: string, stream: "stdout" | "stderr"): void;
  onDone(done: ClaudeInstallDone): void;
  /** 结束后重检（success 判定）；注入以便测试 */
  recheck(): Promise<ClaudeCliStatus>;
  /** 兜底清 WSL 内残留安装进程；注入以便测试 */
  killOrphans?(): Promise<void>;
  spawnFn?: typeof spawn;
  timeoutMs?: number;
}

interface ChildLike {
  stdout: NodeJS.EventEmitter;
  stderr: NodeJS.EventEmitter;
  kill(): boolean;
  on(event: "exit", cb: (code: number | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
}

/**
 * 一次性安装器：spawn wsl.exe 跑 install.sh，按行流式回调。
 * 单例约束由持有方（Ctx.claudeInstaller）保证，本类只管一次生命周期。
 */
export class ClaudeInstaller {
  private child: ChildLike | null = null;
  private finished = false;
  private cancelled = false;
  private timedOut = false;
  private stderrTail = "";
  private timer: NodeJS.Timeout | null = null;
  private flushes: Array<() => void> = [];

  constructor(private readonly opts: ClaudeInstallerOpts) {}

  start(): void {
    const spawnFn = this.opts.spawnFn ?? spawn;
    const child = spawnFn("wsl.exe", ["-e", "bash", "-lc", CLAUDE_INSTALL_COMMAND], {
      windowsHide: true,
      env: { ...process.env, WSL_UTF8: "1" },
    }) as unknown as ChildLike;
    this.child = child;
    this.opts.log.info("claude install 启动", { command: CLAUDE_INSTALL_COMMAND });
    this.wireStream(child.stdout, "stdout");
    this.wireStream(child.stderr, "stderr");
    child.on("error", (err) => this.finish("failed", null, `安装进程启动失败：${err.message}`));
    child.on("exit", (code) => void this.onExit(code));
    this.timer = setTimeout(() => {
      this.timedOut = true;
      child.kill();
    }, this.opts.timeoutMs ?? 10 * 60 * 1000);
  }

  async cancel(): Promise<void> {
    if (this.finished || !this.child) return;
    this.cancelled = true;
    this.child.kill();
    // 探针实测 kill wsl.exe 不传导进 WSL——pkill 兜底（同 daemon 孤儿清理套路）
    await (this.opts.killOrphans ?? (() => runWsl(["--exec", "pkill", "-f", "claude.ai/install.sh"], this.opts.log).then(() => undefined)))();
  }

  private wireStream(stream: NodeJS.EventEmitter, name: "stdout" | "stderr"): void {
    let rest = Buffer.alloc(0);
    stream.on("data", (chunk: Buffer) => {
      rest = Buffer.concat([rest, chunk]);
      let idx = rest.indexOf(0x0a);
      while (idx >= 0) {
        this.emitLine(rest.subarray(0, idx), name);
        rest = rest.subarray(idx + 1);
        idx = rest.indexOf(0x0a);
      }
    });
    this.flushes.push(() => {
      if (rest.length > 0) this.emitLine(rest, name);
      rest = Buffer.alloc(0);
    });
  }

  private emitLine(buf: Buffer, stream: "stdout" | "stderr"): void {
    const line = decodeWslOutput(buf).replace(/\r$/, "");
    if (stream === "stderr") this.stderrTail = `${this.stderrTail}\n${line}`.slice(-2000);
    this.opts.log.debug("claude install 输出", { stream, line: line.slice(0, 500) });
    this.opts.onLine(line, stream);
  }

  private async onExit(code: number | null): Promise<void> {
    this.flushes.forEach((f) => f());
    if (this.timer) clearTimeout(this.timer);
    if (this.cancelled) return this.finish("cancelled", code, "安装已中断");
    if (this.timedOut) return this.finish("failed", code, "安装超时（网络原因？）");
    if (code === 0) {
      const st = await this.opts.recheck();
      if (st.installed) {
        return this.finish("success", 0, st.version ? `安装成功 · v${st.version}` : "安装成功");
      }
      return this.finish("failed", 0, "脚本执行成功但未检测到 claude，请查看日志");
    }
    let msg = `安装脚本失败（退出码 ${code ?? "?"}）`;
    if (/curl:.*not found/i.test(this.stderrTail)) msg += "。请先在 WSL 内安装 curl（sudo apt install curl）";
    return this.finish("failed", code, msg);
  }

  private finish(phase: ClaudeInstallDone["phase"], exitCode: number | null, message: string): void {
    if (this.finished) return;
    this.finished = true;
    if (this.timer) clearTimeout(this.timer);
    this.opts.log.info("claude install 结束", { phase, exitCode, message });
    this.opts.onDone({ phase, exitCode, message });
  }
}
