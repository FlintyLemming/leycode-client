# Claude CLI 检测与安装 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 客户端启动时检测 WSL 内 Claude CLI 是否安装及版本；未安装时非阻断提示，经确认后在应用内执行官方 install.sh 并流式滚动日志（可中断）；设置页「关于」卡与首页展示状态。

**Architecture:** 全部落在 Electron main 进程（方案 A，见规格 `docs/superpowers/specs/2026-07-07-claude-cli-detect-install-design.md`）。新模块 `src/main/claude-cli.ts` 提供纯函数解析、可注入依赖的 `detectClaudeCli` 与 `ClaudeInstaller`；经现有 `leycode2:event` 通道推流；renderer 侧新增全局安装对话框 + 首页提示卡 + 设置页状态行。daemon（Go）零改动。

**Tech Stack:** Electron main（node:child_process spawn wsl.exe）、TypeScript、React + radix Dialog + tailwind、vitest（node 环境，见 vitest.config.ts）。

## Global Constraints

- 注释、UI 文案、commit message 一律中文；commit 格式 `feat: …` / `test: …`（见 git log 风格）。
- 检测/安装命令**必须 `bash -lc`（登录 shell）**：install.sh 装到 `~/.local/bin`，PATH 由 `.profile`/`.bashrc` 注入，非登录 shell 找不到 claude。
- 安装命令唯一事实源：`CLAUDE_INSTALL_COMMAND = "curl -fsSL https://claude.ai/install.sh | bash"`（定义在 contract.ts，main 与 renderer 共用）。
- wsl.exe 调用统一带 `WSL_UTF8: "1"`，输出经 `decodeWslOutput`（`src/main/wsl-parse.ts`）解码。
- `Bootstrap.claudeCli` 为 `null` 表示 WSL 未就绪、无从检测；「未安装」不算 error，`error` 仅表示检测过程本身失败。
- 安装超时 10 分钟；日志行 renderer 侧上限 2000 行。
- 每个任务结束跑 `npm run typecheck` 与 `npm test`，全绿才 commit。
- Button 可用 variant：`default | secondary | tertiary | error | outline`（无 destructive/ghost）。

---

### Task 1: 契约扩展 + preload 透传

**Files:**
- Modify: `src/shared/contract.ts`
- Modify: `src/preload/index.ts`

**Interfaces:**
- Produces（后续所有任务依赖）：`ClaudeCliStatus`、`ClaudeInstallPhase`、`ClaudeInstallDone`、`CLAUDE_INSTALL_COMMAND`、`Bootstrap.claudeCli`、`ClientEvents.claude_cli_status / claude_install_output / claude_install_done`、`IPC2.CLAUDE_RECHECK / CLAUDE_INSTALL_START / CLAUDE_INSTALL_CANCEL`、`LeycodeApi.claudeCli.{recheck,installStart,installCancel}`。

- [ ] **Step 1: contract.ts 增加类型/事件/IPC/API**

在 `contract.ts` 的 `DaemonProcStatus`（约 :130）与 `Bootstrap` 之间插入：

```ts
// ---------- Claude CLI（WSL 内；设计 specs/2026-07-07-claude-cli-detect-install-design.md） ----------

/** 安装命令唯一事实源：main 执行、renderer 确认页展示，两侧共用。 */
export const CLAUDE_INSTALL_COMMAND = "curl -fsSL https://claude.ai/install.sh | bash";

export interface ClaudeCliStatus {
  /** 检测进行中（boot 触发或手动重检） */
  checking: boolean;
  installed: boolean;
  /** 解析自 `claude --version`，未安装/解析失败为 "" */
  version: string;
  /** `command -v claude` 结果，未安装为 "" */
  path: string;
  /** 检测过程本身失败（wsl 调用异常/超时）；「未安装」不算 error */
  error: string;
}

export type ClaudeInstallPhase = "running" | "success" | "failed" | "cancelled";

export interface ClaudeInstallDone {
  phase: Exclude<ClaudeInstallPhase, "running">;
  /** 被 kill（中断/超时）时可能为 null */
  exitCode: number | null;
  message: string;
}
```

`Bootstrap` 接口在 `snapshot` 字段后加一行：

```ts
  /** null = WSL 未就绪，无从检测 */
  claudeCli: ClaudeCliStatus | null;
```

`ClientEvents` 接口在 `binding_removed` 后加：

```ts
  claude_cli_status: ClaudeCliStatus;
  claude_install_output: { line: string; stream: "stdout" | "stderr" };
  claude_install_done: ClaudeInstallDone;
```

`IPC2` 在 `EVENT` 前加：

```ts
  CLAUDE_RECHECK: "leycode2:claudeRecheck",
  CLAUDE_INSTALL_START: "leycode2:claudeInstallStart",
  CLAUDE_INSTALL_CANCEL: "leycode2:claudeInstallCancel",
```

`LeycodeApi` 在 `settings` 块后加：

```ts
  claudeCli: {
    recheck(): Promise<ClaudeCliStatus>;
    /** 已有安装进行中 / WSL 未就绪 → reject */
    installStart(): Promise<void>;
    /** 无安装进行中 → 幂等静默 */
    installCancel(): Promise<void>;
  };
```

- [ ] **Step 2: preload 透传**

`src/preload/index.ts` 的 `api` 对象中，`settings` 块后加：

```ts
  claudeCli: {
    recheck: () => ipcRenderer.invoke(IPC2.CLAUDE_RECHECK),
    installStart: () => ipcRenderer.invoke(IPC2.CLAUDE_INSTALL_START),
    installCancel: () => ipcRenderer.invoke(IPC2.CLAUDE_INSTALL_CANCEL),
  },
```

- [ ] **Step 3: typecheck——预期失败点确认**

Run: `npm run typecheck`
Expected: **FAIL**——`src/main/index.ts` 的 `bootstrapOf()` 返回对象缺少 `claudeCli` 属性（这是 Task 4 的活）。为让本任务独立绿灯，先在 `src/main/index.ts` 的 `bootstrapOf` 返回对象里加占位一行 `claudeCli: null,`（Task 4 会替换为真值），同时 `Ctx` 暂不动。

再跑 `npm run typecheck`，Expected: PASS。

- [ ] **Step 4: 跑全量测试确认无回归**

Run: `npm test`
Expected: PASS（现有 8 个测试文件全绿）

- [ ] **Step 5: Commit**

```bash
git add src/shared/contract.ts src/preload/index.ts src/main/index.ts
git commit -m "feat(contract): Claude CLI 状态/安装事件/IPC 契约与 preload 透传"
```

---

### Task 2: 检测——`parseClaudeCliOutput` + `detectClaudeCli`（TDD）

**Files:**
- Create: `src/main/claude-cli.ts`
- Create: `src/main/claude-cli.test.ts`

**Interfaces:**
- Consumes: `runWsl`/`RunResult`（`src/main/wsl.ts`）、`Logger`（`src/main/log.ts`）、`ClaudeCliStatus`（Task 1）。
- Produces: `parseClaudeCliOutput(stdout: string): { path: string; version: string }`；`detectClaudeCli(log: Logger, run?: WslRunner): Promise<ClaudeCliStatus>`，其中 `type WslRunner = (args: string[], log: Logger, timeoutMs?: number) => Promise<RunResult>`。

- [ ] **Step 1: 写失败测试**

创建 `src/main/claude-cli.test.ts`：

```ts
// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { Logger } from "./log";
import type { RunResult } from "./wsl";
import { detectClaudeCli, parseClaudeCliOutput } from "./claude-cli";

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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm test -- src/main/claude-cli.test.ts`
Expected: FAIL——`Cannot find module './claude-cli'`（或等价的解析错误）

- [ ] **Step 3: 最小实现**

创建 `src/main/claude-cli.ts`：

```ts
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
```

- [ ] **Step 4: 跑测试确认通过**

Run: `npm test -- src/main/claude-cli.test.ts`
Expected: PASS（9 个用例）

- [ ] **Step 5: Commit**

```bash
git add src/main/claude-cli.ts src/main/claude-cli.test.ts
git commit -m "feat(main): WSL 内 Claude CLI 检测（bash -lc 登录 shell + 版本解析）"
```

---

### Task 3: `ClaudeInstaller`——流式安装、跨 chunk 拆行、中断、超时（TDD）

**Files:**
- Modify: `src/main/claude-cli.ts`
- Modify: `src/main/claude-cli.test.ts`

**Interfaces:**
- Consumes: `CLAUDE_INSTALL_COMMAND`、`ClaudeInstallDone`（Task 1）、`decodeWslOutput`（`src/main/wsl-parse.ts`）。
- Produces:

```ts
export interface ClaudeInstallerOpts {
  log: Logger;
  onLine(line: string, stream: "stdout" | "stderr"): void;
  onDone(done: ClaudeInstallDone): void;
  recheck(): Promise<ClaudeCliStatus>;   // 结束后重检（success 判定）
  killOrphans?(): Promise<void>;         // 兜底清 WSL 内残留；默认 runWsl pkill
  spawnFn?: typeof spawn;                // 测试注入
  timeoutMs?: number;                    // 默认 10 分钟
}
export class ClaudeInstaller {
  constructor(opts: ClaudeInstallerOpts);
  start(): void;
  cancel(): Promise<void>;
}
```

- [ ] **Step 1: 写失败测试**

在 `src/main/claude-cli.test.ts` 追加（imports 合并到文件头）：

```ts
import { EventEmitter } from "node:events";
import { vi } from "vitest";
import type { ClaudeInstallDone } from "@shared/contract";
import { ClaudeInstaller } from "./claude-cli";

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

function makeInstaller(recheckInstalled: boolean, timeoutMs?: number): Harness {
  const child = new FakeChild();
  const lines: Array<{ line: string; stream: string }> = [];
  let orphans = false;
  let resolveDone!: (d: ClaudeInstallDone) => void;
  const done = new Promise<ClaudeInstallDone>((r) => { resolveDone = r; });
  const installer = new ClaudeInstaller({
    log: fakeLog,
    onLine: (line, stream) => lines.push({ line, stream }),
    onDone: resolveDone,
    recheck: async () => ({ checking: false, installed: recheckInstalled, version: "2.0.13", path: "/x/claude", error: "" }),
    killOrphans: async () => { orphans = true; },
    spawnFn: (() => child) as never,
    timeoutMs,
  });
  return { child, lines, done, installer, orphansKilled: () => orphans };
}

describe("ClaudeInstaller", () => {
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm test -- src/main/claude-cli.test.ts`
Expected: FAIL——`ClaudeInstaller` 未导出

- [ ] **Step 3: 实现 `ClaudeInstaller`**

在 `src/main/claude-cli.ts` 追加（文件头 imports 增加 `spawn`/`decodeWslOutput`/`CLAUDE_INSTALL_COMMAND`/`ClaudeInstallDone`）：

```ts
import { spawn } from "node:child_process";
import { CLAUDE_INSTALL_COMMAND, type ClaudeCliStatus, type ClaudeInstallDone } from "@shared/contract";
import { decodeWslOutput } from "./wsl-parse";
```

（`ClaudeCliStatus` 的既有 import 合并进上面这行。）文件尾追加：

```ts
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
```

- [ ] **Step 4: 跑测试确认通过**

Run: `npm test -- src/main/claude-cli.test.ts`
Expected: PASS（15 个用例）

- [ ] **Step 5: typecheck + 全量测试 + Commit**

Run: `npm run typecheck && npm test`
Expected: PASS

```bash
git add src/main/claude-cli.ts src/main/claude-cli.test.ts
git commit -m "feat(main): ClaudeInstaller——install.sh 流式输出/中断/超时/curl 缺失识别"
```

---

### Task 4: main 集成——Ctx / boot 检测 / IPC / timeline

**Files:**
- Modify: `src/main/index.ts`
- Modify: `src/main/ipc.ts`

**Interfaces:**
- Consumes: `detectClaudeCli`、`ClaudeInstaller`（Task 2/3）；contract（Task 1）。
- Produces: `Ctx.claudeCli: ClaudeCliStatus | null`、`Ctx.claudeInstaller: ClaudeInstaller | null`、`Ctx.refreshClaudeCli(): Promise<ClaudeCliStatus>`、`Ctx.pushTimeline(kind, title, detail)`；IPC 三通道就绪。

- [ ] **Step 1: index.ts——Ctx 接口与实现**

`Ctx` 接口（`src/main/index.ts:16-32`）增加四个成员（放在 `loginFlow` 之后）：

```ts
  claudeCli: ClaudeCliStatus | null;
  claudeInstaller: ClaudeInstaller | null;
  refreshClaudeCli(): Promise<ClaudeCliStatus>;
  pushTimeline(kind: TimelineEvent["kind"], title: string, detail: string): void;
```

文件头 imports 增加：

```ts
import { ClaudeInstaller, detectClaudeCli } from "./claude-cli";
```

并把 `ClaudeCliStatus` 加进 `@shared/contract` 的 type import 列表。

`ctx = {...}` 初始化（`whenReady` 内）增加：

```ts
    claudeCli: null,
    claudeInstaller: null,
    refreshClaudeCli: async () => {
      ctx.claudeCli = { checking: true, installed: false, version: "", path: "", error: "" };
      ctx.send("claude_cli_status", ctx.claudeCli);
      const st = await detectClaudeCli(ctx.log);
      ctx.claudeCli = st;
      ctx.send("claude_cli_status", st);
      return st;
    },
    pushTimeline: () => {}, // timeline 创建后接管（同 getTimeline 模式）
```

`bootstrapOf()` 中 Task 1 的占位 `claudeCli: null,` 替换为 `claudeCli: ctx.claudeCli,`。

- [ ] **Step 2: index.ts——boot 触发检测 + pushTimeline 接管**

`boot()` 中，`if (!wsl.ok) {...return}` 之后、`try { await deployDaemon(...) }` 之前插入（fire-and-forget，不阻塞 daemon 链路）：

```ts
  void c.refreshClaudeCli();
```

`whenReady` 内现有的：

```ts
  const pushTimeline = (kind: Parameters<Timeline["push"]>[0], title: string, detail: string) => {
    ctx.send("timeline", timeline.push(kind, title, detail));
  };
```

之前加一行接管，并让局部函数复用它：

```ts
  ctx.pushTimeline = (kind, title, detail) => ctx.send("timeline", timeline.push(kind, title, detail));
  const pushTimeline = ctx.pushTimeline;
```

（即删除原局部定义，改为上面两行。）

- [ ] **Step 3: ipc.ts——三个 handler**

`src/main/ipc.ts` 文件头 import 增加：

```ts
import { ClaudeInstaller } from "./claude-cli";
```

`registerIpc` 内（`COPY_TEXT` handler 之前）追加：

```ts
  ipcMain.handle(IPC2.CLAUDE_RECHECK, () => {
    if (!ctx.wsl?.ok) throw new Error("WSL 未就绪");
    return ctx.refreshClaudeCli();
  });

  ipcMain.handle(IPC2.CLAUDE_INSTALL_START, () => {
    if (!ctx.wsl?.ok) throw new Error("WSL 未就绪");
    if (ctx.claudeInstaller) throw new Error("已有安装进行中");
    const installer = new ClaudeInstaller({
      log: ctx.log,
      onLine: (line, stream) => ctx.send("claude_install_output", { line, stream }),
      onDone: (done) => {
        ctx.claudeInstaller = null;
        ctx.send("claude_install_done", done);
        const title =
          done.phase === "success" ? "Claude CLI 安装成功"
          : done.phase === "cancelled" ? "Claude CLI 安装已中断"
          : "Claude CLI 安装失败";
        ctx.pushTimeline(done.phase === "failed" ? "error" : "info", title, done.message);
      },
      recheck: () => ctx.refreshClaudeCli(),
    });
    ctx.claudeInstaller = installer;
    ctx.pushTimeline("info", "开始安装 Claude CLI", "");
    installer.start();
  });

  ipcMain.handle(IPC2.CLAUDE_INSTALL_CANCEL, () => ctx.claudeInstaller?.cancel());
```

- [ ] **Step 4: 验证**

Run: `npm run typecheck && npm test`
Expected: PASS（注意 `tsconfig.node` 覆盖 main；若 `TimelineEvent` 未在 index.ts 的 import 列表中会报错——它已在，确认无新增遗漏）

- [ ] **Step 5: Commit**

```bash
git add src/main/index.ts src/main/ipc.ts
git commit -m "feat(main): boot 顺带检测 Claude CLI + 安装/重检/中断 IPC 与时间线接线"
```

---

### Task 5: renderer store + 首页显隐 selector（TDD）

**Files:**
- Modify: `src/renderer/src/store/app-store.tsx`
- Modify: `src/renderer/src/pages/home-selectors.ts`
- Test: `src/renderer/src/pages/home-selectors.test.ts`

**Interfaces:**
- Produces: `useApp()` 新增 `claudeCli: ClaudeCliStatus | null`、`claudeInstallOpen: boolean`、`setClaudeInstallOpen(open: boolean): void`；`showClaudeCliCard(st: ClaudeCliStatus | null): boolean`。

- [ ] **Step 1: 写失败测试（selector）**

`src/renderer/src/pages/home-selectors.test.ts` 追加（import 行合并）：

```ts
import type { ClaudeCliStatus } from "@shared/contract";
import { showClaudeCliCard } from "./home-selectors";

describe("showClaudeCliCard", () => {
  const base: ClaudeCliStatus = { checking: false, installed: false, version: "", path: "", error: "" };
  it("未安装且检测正常结束 → 显示", () => {
    expect(showClaudeCliCard(base)).toBe(true);
  });
  it("null（WSL 未就绪）→ 不显示", () => {
    expect(showClaudeCliCard(null)).toBe(false);
  });
  it("检测中 → 不显示", () => {
    expect(showClaudeCliCard({ ...base, checking: true })).toBe(false);
  });
  it("已安装 → 不显示", () => {
    expect(showClaudeCliCard({ ...base, installed: true, version: "2.0.13" })).toBe(false);
  });
  it("检测失败 → 首页不打扰（设置页可见）", () => {
    expect(showClaudeCliCard({ ...base, error: "boom" })).toBe(false);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm test -- src/renderer/src/pages/home-selectors.test.ts`
Expected: FAIL——`showClaudeCliCard` 未导出

- [ ] **Step 3: 实现 selector + store**

`home-selectors.ts` 文件头 import 增加 `ClaudeCliStatus`，文件尾追加：

```ts
/** 首页 Claude CLI 提示卡显隐：未安装才提示；检测失败不在首页打扰（设置页可见）。 */
export function showClaudeCliCard(st: ClaudeCliStatus | null): boolean {
  return !!st && !st.checking && !st.installed && !st.error;
}
```

`app-store.tsx`：

1. type import 增加 `ClaudeCliStatus`。
2. `AppStore` 接口增加：

```ts
  claudeCli: ClaudeCliStatus | null;
  claudeInstallOpen: boolean;
  setClaudeInstallOpen(open: boolean): void;
```

3. `AppProvider` 内增加 state：

```ts
  const [claudeCli, setClaudeCli] = useState<ClaudeCliStatus | null>(null);
  const [claudeInstallOpen, setClaudeInstallOpen] = useState(false);
```

4. `refreshBootstrap` 中 `if (b.snapshot) setSnapshot(b.snapshot);` 后加：

```ts
    setClaudeCli(b.claudeCli);
```

5. `subs` 数组追加一项：

```ts
      api.on("claude_cli_status", setClaudeCli),
```

6. `value` 的 useMemo 对象与依赖数组均加入 `claudeCli, claudeInstallOpen, setClaudeInstallOpen`（`setClaudeInstallOpen` 是 useState setter，引用稳定，进依赖数组无害）。

- [ ] **Step 4: 验证**

Run: `npm run typecheck && npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/renderer/src/store/app-store.tsx src/renderer/src/pages/home-selectors.ts src/renderer/src/pages/home-selectors.test.ts
git commit -m "feat(renderer): store 接入 Claude CLI 状态与安装对话框开关 + 首页提示卡 selector"
```

---

### Task 6: 安装对话框组件 + 挂载

**Files:**
- Create: `src/renderer/src/components/claude-install-dialog.tsx`
- Modify: `src/renderer/src/App.tsx`

**Interfaces:**
- Consumes: `useApp()` 的 `claudeInstallOpen/setClaudeInstallOpen`（Task 5）、`api.claudeCli.*`（Task 1）、`CLAUDE_INSTALL_COMMAND`。
- Produces: `<ClaudeInstallDialog />`（无 props，全局单例，靠 store 开合）。

- [ ] **Step 1: 组件实现**

创建 `src/renderer/src/components/claude-install-dialog.tsx`：

```tsx
import { useEffect, useRef, useState } from "react";
import { ArrowDown, Loader2 } from "lucide-react";
import { CLAUDE_INSTALL_COMMAND, type ClaudeInstallDone } from "@shared/contract";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useApp } from "@/store/app-store";

type Phase = "confirm" | "running" | ClaudeInstallDone["phase"];
interface LogLine { id: number; text: string; stream: "stdout" | "stderr" }

const MAX_LINES = 2000;

/** 全局安装对话框：confirm（同意环节）→ running（滚动日志，可中断）→ done。 */
export function ClaudeInstallDialog() {
  const { api, boot, claudeInstallOpen, setClaudeInstallOpen } = useApp();
  const [phase, setPhase] = useState<Phase>("confirm");
  const [lines, setLines] = useState<LogLine[]>([]);
  const [doneMsg, setDoneMsg] = useState("");
  const [confirmClose, setConfirmClose] = useState(false);
  const [stick, setStick] = useState(true); // 自动滚底；用户上滚即暂停
  const boxRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(0);

  const running = phase === "running";

  useEffect(() => {
    if (!api || !claudeInstallOpen) return;
    const subs = [
      api.on("claude_install_output", ({ line, stream }) =>
        setLines((ls) => [...ls, { id: nextId.current++, text: line, stream }].slice(-MAX_LINES)),
      ),
      api.on("claude_install_done", (d) => {
        setPhase(d.phase);
        setDoneMsg(d.message);
      }),
    ];
    return () => subs.forEach((u) => u());
  }, [api, claudeInstallOpen]);

  useEffect(() => {
    if (stick && boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [lines, stick]);

  if (!api) return null;

  const close = () => {
    setClaudeInstallOpen(false);
    setPhase("confirm");
    setLines([]);
    setDoneMsg("");
    setConfirmClose(false);
    setStick(true);
  };

  const start = () => {
    setLines([]);
    setDoneMsg("");
    setStick(true);
    setPhase("running");
    api.claudeCli.installStart().catch((e: Error) => {
      setPhase("failed");
      setDoneMsg(e.message);
    });
  };

  const onScroll = () => {
    const el = boxRef.current;
    if (el) setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
  };

  return (
    <>
      <Dialog open={claudeInstallOpen} onOpenChange={(o) => !o && (running ? setConfirmClose(true) : close())}>
        <DialogContent
          className="max-w-2xl"
          onEscapeKeyDown={(e) => running && e.preventDefault()}
          onPointerDownOutside={(e) => running && e.preventDefault()}
        >
          <DialogHeader><DialogTitle>安装 Claude CLI</DialogTitle></DialogHeader>

          {phase === "confirm" ? (
            <div className="space-y-3 text-sm">
              <p className="text-muted-foreground">
                将在 WSL（{boot?.wsl?.distro || "-"}）内执行官方安装脚本，安装到当前用户目录：
              </p>
              <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">{CLAUDE_INSTALL_COMMAND}</pre>
            </div>
          ) : (
            <div className="relative">
              <div
                ref={boxRef}
                onScroll={onScroll}
                className="h-80 overflow-y-auto rounded-md bg-zinc-950 p-3 font-mono text-xs leading-5 text-zinc-200"
              >
                {lines.map((l) => (
                  <div key={l.id} className={l.stream === "stderr" ? "text-red-400" : undefined}>
                    {l.text || " "}
                  </div>
                ))}
                {running && lines.length === 0 && <div className="text-zinc-500">正在启动安装脚本…</div>}
              </div>
              {!stick && (
                <Button
                  size="sm"
                  variant="outline"
                  className="absolute bottom-2 right-2"
                  onClick={() => {
                    setStick(true);
                    if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
                  }}
                >
                  <ArrowDown className="mr-1 h-3 w-3" /> 回到底部
                </Button>
              )}
            </div>
          )}

          {phase === "success" && <p className="text-sm text-green-600">{doneMsg}</p>}
          {phase === "failed" && (
            <p className="text-sm text-destructive">{doneMsg}（可在设置页打开 Windows 日志查看详情）</p>
          )}
          {phase === "cancelled" && <p className="text-sm text-muted-foreground">{doneMsg}</p>}

          <DialogFooter>
            {phase === "confirm" && (
              <>
                <Button variant="outline" onClick={close}>取消</Button>
                <Button onClick={start}>开始安装</Button>
              </>
            )}
            {running && (
              <Button variant="outline" onClick={() => void api.claudeCli.installCancel()}>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" /> 中断安装
              </Button>
            )}
            {(phase === "failed" || phase === "cancelled") && (
              <>
                <Button variant="outline" onClick={close}>关闭</Button>
                <Button onClick={start}>重试</Button>
              </>
            )}
            {phase === "success" && <Button onClick={close}>关闭</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 安装中点 ×：关闭必先中断，不留状态不明的后台进程 */}
      <Dialog open={confirmClose} onOpenChange={setConfirmClose}>
        <DialogContent>
          <DialogHeader><DialogTitle>中断并关闭？</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">安装仍在进行。关闭窗口将中断安装（之后可重试）。</p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmClose(false)}>继续安装</Button>
            <Button
              variant="error"
              onClick={() => void api.claudeCli.installCancel().finally(close)}
            >
              中断并关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
```

- [ ] **Step 2: App.tsx 挂载**

`src/renderer/src/App.tsx`：import 增加

```tsx
import { ClaudeInstallDialog } from "@/components/claude-install-dialog";
```

`MainShell` 返回的 JSX 中 `<InitialApplyDialog />` 后加一行：

```tsx
      <ClaudeInstallDialog />
```

- [ ] **Step 3: 验证**

Run: `npm run typecheck && npm test`
Expected: PASS（组件无单测——事件订阅/滚动为薄 UI 层，行为在手测清单覆盖）

- [ ] **Step 4: Commit**

```bash
git add src/renderer/src/components/claude-install-dialog.tsx src/renderer/src/App.tsx
git commit -m "feat(renderer): Claude CLI 安装对话框——确认/滚动日志/中断/重试"
```

---

### Task 7: 首页提示卡 + 设置页状态行

**Files:**
- Modify: `src/renderer/src/pages/home.tsx`
- Modify: `src/renderer/src/pages/settings.tsx`

**Interfaces:**
- Consumes: `showClaudeCliCard`（Task 5）、`useApp().claudeCli / setClaudeInstallOpen`（Task 5）、`api.claudeCli.recheck`（Task 1）。

- [ ] **Step 1: 首页提示卡**

`home.tsx`：

1. lucide import 增加 `Terminal`；`./home-selectors` import 增加 `showClaudeCliCard`。
2. `useApp()` 解构增加 `claudeCli, setClaudeInstallOpen`：

```tsx
  const { api, snapshot, timeline, claudeCli, setClaudeInstallOpen } = useApp();
```

3. `{snap.configAvailable && (...)}` 块之后、第一张 `<Card>`（配置同步）之前插入：

```tsx
      {showClaudeCliCard(claudeCli) && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
          <span className="flex items-center gap-2">
            <Terminal className="h-4 w-4" /> 未检测到 Claude CLI——Claude Code 需要它在 WSL 内运行。
          </span>
          <Button size="sm" onClick={() => setClaudeInstallOpen(true)}>安装…</Button>
        </div>
      )}
```

- [ ] **Step 2: 设置页「关于」卡状态行**

`settings.tsx`：

1. lucide import 增加 `Loader2, RefreshCw`。
2. `useApp()` 解构增加 `claudeCli, setClaudeInstallOpen`：

```tsx
  const { api, boot, snapshot, refreshBootstrap, claudeCli, setClaudeInstallOpen } = useApp();
```

3. 「关于」卡中 `<Row label="daemon">…</Row>` 之后插入：

```tsx
          <Row label="Claude CLI" hint="WSL 内的 claude 命令">
            <span className="flex items-center gap-2 text-sm">
              {!boot?.wsl?.ok ? (
                <span>-</span>
              ) : !claudeCli || claudeCli.checking ? (
                <span className="flex items-center gap-1 text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" /> 检测中…
                </span>
              ) : claudeCli.error ? (
                <span className="text-destructive" title={claudeCli.error}>检测失败</span>
              ) : claudeCli.installed ? (
                <span title={claudeCli.path}>{claudeCli.version ? `v${claudeCli.version} · ` : ""}已安装</span>
              ) : (
                <>
                  <span className="text-muted-foreground">未安装</span>
                  <Button variant="outline" size="sm" onClick={() => setClaudeInstallOpen(true)}>安装…</Button>
                </>
              )}
              <button
                aria-label="重新检测 Claude CLI"
                disabled={!boot?.wsl?.ok || claudeCli?.checking}
                onClick={() => void api.claudeCli.recheck().catch((e: Error) => errToast(e.message))}
              >
                <RefreshCw className="h-3 w-3" />
              </button>
            </span>
          </Row>
```

- [ ] **Step 3: 验证**

Run: `npm run typecheck && npm test`
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git add src/renderer/src/pages/home.tsx src/renderer/src/pages/settings.tsx
git commit -m "feat(renderer): 首页 Claude CLI 提示卡 + 设置页状态/版本行与重检按钮"
```

---

### Task 8: README 手测清单 + 收尾验证

**Files:**
- Modify: `README.md`（「手测清单（Windows + WSL 真机）」节，:33 起）

- [ ] **Step 1: 追加手测组**

在 README「异常与生命周期」组之前插入：

```markdown
Claude CLI：
- [ ] 干净 WSL：首页出提示卡；「安装…」弹确认框显示完整命令；同意后日志滚动到成功、版本上屏、提示卡消失
- [ ] 安装中点「中断安装」：脚本进程停（WSL 内 pgrep -f install.sh 为空）、状态=已中断、可重试
- [ ] 断网点安装：curl 报错即失败提示；或长挂 10 分钟后报「安装超时」
- [ ] WSL 无 curl：失败提示含「sudo apt install curl」
- [ ] 已装机器：启动后设置页直接显示 vX.Y.Z；「重新检测」可用；首页无提示卡
- [ ] 安装中点 ×：弹「中断并关闭？」，确认后无后台残留
```

- [ ] **Step 2: 全量收尾验证**

Run: `npm run typecheck && npm test`
Expected: 两个 tsconfig 均无错误；全部测试文件 PASS

- [ ] **Step 3: Commit**

```bash
git add README.md
git commit -m "docs: 手测清单补 Claude CLI 检测/安装组"
```
