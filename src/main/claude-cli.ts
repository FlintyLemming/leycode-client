/**
 * WSL 内 Claude CLI 的检测与安装。
 * 设计：docs/superpowers/specs/2026-07-07-claude-cli-detect-install-design.md
 * 检测/安装必须走 bash -lc（登录 shell）：install.sh 装到 ~/.local/bin，
 * PATH 由 .profile/.bashrc 注入，`wsl --exec which claude` 这类非登录 shell 找不到。
 */
import { spawn } from "node:child_process";
import { CLAUDE_INSTALL_SH_URL, type ClaudeCliStatus, type ClaudeInstallDone } from "@shared/contract";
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

/**
 * 分阶段包装脚本，替代裸 `curl -fsSL … | bash`。
 * 实测根因（2026-07-07）：官方 install.sh 在打印第一行输出之前，会用完全静默的
 * curl -fsSL 下载约 250MB 的 claude 二进制——普通网络下有数分钟零输出，
 * 在 UI 和终端里都表现为"卡死"。包装脚本做三件事：
 *  1. 先单独下载 install.sh（-sS：静默但错误可见），失败立刻退出而不是被管道吞掉；
 *  2. 执行前声明大下载，并用后台 watcher 盯 ~/.claude/downloads 每 3 秒汇报已下载 MB 数；
 *  3. trap 确保被中断（pkill）时连同 watcher/内层 curl 一起进程组退场。
 * 临时文件名 leycode-claude-install 同时是 cancel() 里 pkill 的匹配锚点。
 *
 * watcher 实测校准（2026-07-07）：官方流程实际下载**两次** 250MB——
 * install.sh 先下到 ~/.claude/downloads（可见增长），随后 claude install 又在
 * 内存里下载一遍 native build，仅在完成时一次性写入 ~/.local/share/claude
 * （期间零输出零文件增长，本机实测约 228 秒）。因此 watcher：
 * 两个目录都盯、数值不变时不重复刷屏、静默 30 秒给一条带耗时的心跳。
 */
export const claudeInstallScript = `set -u
trap 'kill 0 2>/dev/null' TERM INT
tmp=/tmp/leycode-claude-install.sh
echo "[leycode] 1/2 下载官方安装脚本 install.sh ..."
if ! curl -fsS -L --connect-timeout 20 -o "$tmp" ${CLAUDE_INSTALL_SH_URL}; then
  echo "[leycode] install.sh 下载失败（网络不通？）" >&2
  exit 10
fi
echo "[leycode] 2/2 执行安装脚本：官方流程共需下载两段约 250MB 组件（第二段无进度可显示），整体通常 5-15 分钟——"
(
  last=""
  quiet=0
  while sleep 3; do
    d=$(du -m "$HOME"/.claude/downloads/claude-* 2>/dev/null | sort -rn | head -n 1 | cut -f1)
    v=$(du -sm "$HOME/.local/share/claude" 2>/dev/null | cut -f1)
    cur="\${d:-0}:\${v:-0}"
    if [ "$cur" != "$last" ]; then
      last="$cur"
      quiet=0
      echo "[leycode] 进度：安装包 \${d:-0} MB，已安装组件 \${v:-0} MB"
    else
      quiet=$((quiet + 1))
      if [ $((quiet % 10)) -eq 0 ]; then
        echo "[leycode] 仍在执行（已 \${SECONDS} 秒）：claude install 阶段的第二段下载不落盘、无进度，请耐心等待或中断"
      fi
    fi
  done
) &
watcher=$!
bash "$tmp"
rc=$?
kill "$watcher" 2>/dev/null
rm -f "$tmp"
exit $rc
`;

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
    // stdin 接 /dev/null：install.sh 及其拉起的 claude install 检测到非 TTY 即走非交互路径，
    // 不给任何 read 阻塞的机会
    const child = spawnFn("wsl.exe", ["-e", "bash", "-lc", claudeInstallScript], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WSL_UTF8: "1" },
    }) as unknown as ChildLike;
    this.child = child;
    this.opts.log.info("claude install 启动", { url: CLAUDE_INSTALL_SH_URL });
    this.wireStream(child.stdout, "stdout");
    this.wireStream(child.stderr, "stderr");
    child.on("error", (err) => this.finish("failed", null, `安装进程启动失败：${err.message}`));
    child.on("exit", (code) => void this.onExit(code));
    // 250MB 组件 + 慢网络：10 分钟会误杀正常下载，放宽到 30 分钟（有中断按钮兜底）
    this.timer = setTimeout(() => {
      this.timedOut = true;
      child.kill();
    }, this.opts.timeoutMs ?? 30 * 60 * 1000);
  }

  async cancel(): Promise<void> {
    if (this.finished || !this.child) return;
    this.cancelled = true;
    this.child.kill();
    // 探针实测 kill wsl.exe 不传导进 WSL——pkill 兜底（同 daemon 孤儿清理套路）：
    // 先杀包装/内层 bash（触发 trap 清进程组），再补杀可能残留的二进制下载 curl
    await (this.opts.killOrphans ?? (async () => {
      await runWsl(["--exec", "pkill", "-f", "leycode-claude-install"], this.opts.log);
      await runWsl(["--exec", "pkill", "-f", "claude-code-releases"], this.opts.log);
    }))();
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
