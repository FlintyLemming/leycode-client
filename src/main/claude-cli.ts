/**
 * WSL 内 Claude CLI 的检测与安装。
 * 设计：docs/superpowers/specs/2026-07-07-claude-cli-detect-install-design.md
 * 检测/安装必须走 bash -lc（登录 shell）：install.sh 装到 ~/.local/bin，
 * PATH 由 .profile/.bashrc 注入，`wsl --exec which claude` 这类非登录 shell 找不到。
 */
import type { ClaudeCliStatus } from "@shared/contract";
import type { Logger } from "./log";
import { runWsl, type RunResult } from "./wsl";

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
