# Leycode Electron 壳 Plan · Part 3/6 — Task S5–S6（DaemonClient/登录）

> 本文件是该实现计划的一部分。全局约束、契约附录与任务索引见 [00-overview.md](00-overview.md)——执行任何任务前先读它。任务按编号顺序执行。

### Task S5: DaemonClient（子进程管理 + JSONL 客户端 + 退避重拉）

**Files:**
- Create: `src/main/daemon.ts`
- Create: `test/fake-daemon.mjs`（测试夹具）
- Test: `src/main/daemon.test.ts`

**Interfaces:**
- Produces:
  - `DaemonClientOptions{ command: string; args: string[]; log: Logger; onEvent(name: string, payload: Record<string, unknown>): void; onStatus(s: DaemonProcStatus): void; beforeSpawn?: () => Promise<void>; forceKill?: () => Promise<void> }`——`beforeSpawn` 在每次拉起前执行（生产 = pkill 清理孤儿 daemon；探针实测 kill wsl.exe 不传导到 WSL 内进程，main 崩溃会留孤儿）
  - `class DaemonClient`：`start(): void`、`request<T>(cmd: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T>`、`stop(): Promise<void>`（关 stdin → 等 3s → `forceKill`（生产 = `wsl.exe --exec pkill -f .leycode/bin/leycode-daemon`）→ `child.kill()`）、`status(): DaemonProcStatus`
- 重拉策略（设计 §4.2）：非 stop 触发的退出 → 1s/2s/4s…上限 60s 重拉；**连续 5 次**「拉起后未收到任何合法协议行即退出」→ 停止重拉并 `onStatus({running:false, failures:5,…})`；收到任意合法行即清零 failures。
- 每次收发行 debug 日志；stderr 每行 → `log.child("daemon-stderr").info`。
- Consumes: S2 `DaemonProcStatus`、S3 `Logger`。生产侧 command=`"wsl.exe"`、args=`daemonSpawnArgs(home)`（S4）；测试用 `process.execPath` + fake-daemon.mjs。

- [ ] **Step 1: 写夹具 test/fake-daemon.mjs**

```js
// 测试用假 daemon：按 stdio 协议应答。模式经 argv[2]：
//   echo（默认）— 应答 {id, ok:true, data:{cmd}}，并在启动时发一个事件
//   crash-after-first — 应答第一个请求后 exit(3)
//   silent-crash — 不应答直接 exit(4)（测连续失败停拉）
import readline from "node:readline";

const mode = process.argv[2] ?? "echo";
if (mode === "silent-crash") process.exit(4);

console.log(JSON.stringify({ event: "state_changed", snapshot: { loggedIn: false } }));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (l) => {
  let req;
  try {
    req = JSON.parse(l);
  } catch {
    return;
  }
  console.log(JSON.stringify({ id: req.id, ok: true, data: { cmd: req.cmd, echo: req.echo ?? null } }));
  if (mode === "crash-after-first") process.exit(3);
});
rl.on("close", () => process.exit(0));
```

- [ ] **Step 2: 写失败测试**

`src/main/daemon.test.ts`：

```ts
// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import type { DaemonProcStatus } from "@shared/contract";
import { DaemonClient } from "./daemon";
import { createLogger } from "./log";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const fake = join(__dirname, "../../test/fake-daemon.mjs");
const log = createLogger(mkdtempSync(join(tmpdir(), "leyd-")));

function makeClient(mode = "echo", overrides: Partial<ConstructorParameters<typeof DaemonClient>[0]> = {}) {
  const events: Array<[string, unknown]> = [];
  const statuses: DaemonProcStatus[] = [];
  const client = new DaemonClient({
    command: process.execPath,
    args: [fake, mode],
    log,
    onEvent: (n, p) => events.push([n, p]),
    onStatus: (s) => statuses.push(s),
    restartBaseMs: 20, // 测试加速（生产默认 1000）
    ...overrides,
  });
  return { client, events, statuses };
}

describe("DaemonClient", () => {
  it("request 按 id 配对响应，事件转发", async () => {
    const { client, events } = makeClient();
    client.start();
    const data = await client.request<{ cmd: string; echo: string }>("status", { echo: "hi" });
    expect(data.cmd).toBe("status");
    expect(data.echo).toBe("hi");
    await vi.waitFor(() => expect(events.some(([n]) => n === "state_changed")).toBe(true));
    await client.stop();
  });

  it("崩溃后退避重拉，新请求可用", async () => {
    const { client } = makeClient("crash-after-first");
    client.start();
    await client.request("status");
    // 子进程已退出 → 等待重拉后再次可用
    await vi.waitFor(async () => {
      await expect(client.request("status", {}, 2000)).resolves.toBeTruthy();
    }, { timeout: 5000 });
    await client.stop();
  });

  it("连续 5 次静默崩溃 → 停止重拉并上报 failures", async () => {
    const { client, statuses } = makeClient("silent-crash");
    client.start();
    await vi.waitFor(() => {
      expect(statuses.some((s) => !s.running && s.failures >= 5)).toBe(true);
    }, { timeout: 10000 });
    await client.stop();
  });

  it("stop 关 stdin 后子进程正常退出，飞行中请求被拒绝", async () => {
    const { client } = makeClient();
    client.start();
    await client.request("status");
    await client.stop();
    await expect(client.request("status", {}, 500)).rejects.toThrow();
  });
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `npx vitest run src/main/daemon.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 4: 实现 daemon.ts**

```ts
/**
 * daemon 子进程管理 + stdio JSON-lines 客户端（设计 §4.2 / §8.2）。
 * 生产：command="wsl.exe"、args=["--exec", <abs>/leycode-daemon, "--stdio"]。
 * stdout 每行一个 JSON：{id,ok,data|error} 响应 | {event,...} 事件。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { DaemonProcStatus } from "@shared/contract";
import type { Logger } from "./log";

export interface DaemonClientOptions {
  command: string;
  args: string[];
  log: Logger;
  onEvent(name: string, payload: Record<string, unknown>): void;
  onStatus(s: DaemonProcStatus): void;
  /** 每次拉起前执行：清理孤儿实例（探针实测 kill wsl.exe 不传导，须 pkill） */
  beforeSpawn?: () => Promise<void>;
  forceKill?: () => Promise<void>;
  restartBaseMs?: number;
}

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
  timer: NodeJS.Timeout;
  cmd: string;
}

const MAX_SILENT_FAILURES = 5;

export class DaemonClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private stopped = false;
  private failures = 0;
  private restarting = false;
  private gotValidLine = false;
  private daemonVersion = "";
  private log: Logger;

  constructor(private opts: DaemonClientOptions) {
    this.log = opts.log.child("daemon");
  }

  status(): DaemonProcStatus {
    return {
      running: this.child !== null && !this.restarting,
      restarting: this.restarting,
      failures: this.failures,
      daemonVersion: this.daemonVersion,
    };
  }

  private pushStatus(): void {
    this.opts.onStatus(this.status());
  }

  start(): void {
    this.stopped = false;
    void this.spawnChild();
  }

  private async spawnChild(): Promise<void> {
    this.gotValidLine = false;
    this.restarting = false;
    try {
      await this.opts.beforeSpawn?.();
    } catch (err) {
      this.log.warn("beforeSpawn 清理失败（继续拉起）", { err: String(err) });
    }
    if (this.stopped) return;
    this.log.info("拉起 daemon", { command: this.opts.command, args: this.opts.args });
    const child = spawn(this.opts.command, this.opts.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;

    createInterface({ input: child.stdout }).on("line", (line) => this.handleLine(line));
    createInterface({ input: child.stderr }).on("line", (line) => this.log.child("stderr").info(line));

    child.on("error", (err) => this.log.error("daemon 进程错误", { err: String(err) }));
    child.on("exit", (code, signal) => {
      this.log.warn("daemon 退出", { code, signal, stopped: this.stopped, gotValidLine: this.gotValidLine });
      this.child = null;
      const err = new Error("daemon 已退出");
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      if (this.stopped) return;
      this.failures = this.gotValidLine ? 0 : this.failures + 1;
      if (this.failures >= MAX_SILENT_FAILURES) {
        this.log.error("daemon 连续拉起失败，停止重试", { failures: this.failures });
        this.pushStatus();
        return;
      }
      this.restarting = true;
      this.pushStatus();
      const base = this.opts.restartBaseMs ?? 1000;
      const delay = Math.min(base * 2 ** Math.max(this.failures, 0), 60000);
      setTimeout(() => {
        if (!this.stopped) void this.spawnChild();
      }, delay);
    });
    this.pushStatus();
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.log.warn("非法协议行", { line: line.slice(0, 200) });
      return;
    }
    if (!this.gotValidLine) {
      this.gotValidLine = true;
      this.failures = 0;
      this.pushStatus();
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) {
        this.log.debug("命令成功", { cmd: p.cmd });
        p.resolve(msg.data);
      } else {
        const e = (msg.error ?? {}) as { code?: string; message?: string };
        this.log.warn("命令失败", { cmd: p.cmd, code: e.code, message: e.message });
        p.reject(new Error(e.message ?? "daemon 返回未知错误"));
      }
      return;
    }
    if (typeof msg.event === "string") {
      const { event, ...payload } = msg;
      if (event === "state_changed") {
        const snap = payload.snapshot as { daemonVersion?: string } | undefined;
        if (snap?.daemonVersion) this.daemonVersion = snap.daemonVersion;
      }
      this.opts.onEvent(event as string, payload);
    }
  }

  request<T>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 60000): Promise<T> {
    const child = this.child;
    if (!child || this.stopped) {
      return Promise.reject(new Error("daemon 未运行"));
    }
    const id = this.nextId++;
    this.log.debug("发送命令", { id, cmd });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`daemon 命令超时: ${cmd}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, cmd });
      child.stdin.write(JSON.stringify({ id, cmd, ...args }) + "\n", (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const child = this.child;
    if (!child) return;
    this.log.info("停止 daemon（关 stdin → EOF）");
    child.stdin.end();
    const exited = await Promise.race([
      new Promise<boolean>((r) => child.once("exit", () => r(true))),
      new Promise<boolean>((r) => setTimeout(() => r(false), 3000)),
    ]);
    if (!exited) {
      this.log.warn("daemon 3 秒未退出，执行兜底 kill");
      try {
        await this.opts.forceKill?.();
      } catch (err) {
        this.log.error("forceKill 失败", { err: String(err) });
      }
      child.kill();
    }
    this.child = null;
  }
}
```

- [ ] **Step 5: 跑测试通过**

Run: `npx vitest run src/main/daemon.test.ts`
Expected: PASS（4 个用例）

- [ ] **Step 6: Commit**

```bash
git add src/main/daemon.ts src/main/daemon.test.ts test/fake-daemon.mjs
git commit -m "feat(shell): DaemonClient——JSONL 请求配对、事件转发、退避重拉与 EOF 优雅停止"
```

---

### Task S6: 浏览器回环 + PKCE 登录与设备登记

**Files:**
- Create: `src/main/pkce.ts`
- Create: `src/main/auth.ts`
- Test: `src/main/pkce.test.ts`
- Test: `src/main/auth.test.ts`

**Interfaces:**
- Produces:
  - `pkce.ts`：`genVerifier(): string`（43 字符 base64url）、`challengeOf(verifier: string): string`、`genState(): string`
  - `auth.ts`：
    - `RegisterOutcome{ serverUrl: string; deviceId: string; deviceToken: string; syncEnabled: boolean; group: {id,slug,name}; account: {displayName,email} }`
    - `LoginFlowDeps{ hubUrl: string; hostname: string; wslDistro: string; log: Logger; openBrowser(url: string): void; onPhase(s: LoginState): void }`
    - `class LoginFlow`：`run(): Promise<RegisterOutcome>`（抛错 = 失败/取消）、`chooseGroup(groupId: number): void`、`cancel(): void`
- 流程（块四 §4.1-§4.3，端点均已实装）：loopback（127.0.0.1 随机端口 32768-60999，3 次重试）→ 系统浏览器开 `<hub>/cli-login?callback=…&code_challenge=…&state=…`（**snake_case** 查询参数）→ 回调校验 state 取 ticket → `POST /api/device/auth/exchange {ticket, codeVerifier}` → sessionToken（仅内存）→ `GET /api/device/me/groups`（0 组=报错；1 组=直落；多组=onPhase select_group 等 chooseGroup）→ `POST /api/device/register {hostname, wslDistro, agentKinds:["claude"], groupId}` → RegisterOutcome。总超时 5 分钟。
- 日志记每步（不含 token 值）；回调页返回中文 HTML「授权完成，请返回 Leycode 客户端」。
- Consumes: S2 `LoginState/DeviceGroupOption`、S3 `Logger`。调用方（S7）把 Outcome 交 `daemon.request("adopt_device", …)` 后即弃。

- [ ] **Step 1: 写失败测试**

`src/main/pkce.test.ts`：

```ts
// @vitest-environment node
import { describe, expect, it } from "vitest";
import { challengeOf, genState, genVerifier } from "./pkce";

describe("pkce", () => {
  it("RFC 7636 附录 B 测试向量", () => {
    expect(challengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });
  it("verifier 43 字符 base64url、state ≥ 8", () => {
    expect(genVerifier()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(genState().length).toBeGreaterThanOrEqual(8);
    expect(genVerifier()).not.toBe(genVerifier());
  });
});
```

`src/main/auth.test.ts`：

```ts
// @vitest-environment node
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { LoginState } from "@shared/contract";
import { LoginFlow } from "./auth";
import { createLogger } from "./log";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const log = createLogger(mkdtempSync(join(tmpdir(), "leyauth-")));

/** 假 hub：exchange / me/groups / register。groups 数量可配。 */
function fakeHub(groupCount: number): Promise<{ server: Server; url: string; seen: Record<string, unknown> }> {
  const seen: Record<string, unknown> = {};
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/device/auth/exchange") {
        seen.exchange = JSON.parse(body);
        res.end(JSON.stringify({ sessionToken: "lds_test", expiresIn: 300, account: { displayName: "张三", email: "z@x.com" } }));
      } else if (req.url === "/api/device/me/groups") {
        seen.groupsAuth = req.headers.authorization;
        const groups = Array.from({ length: groupCount }, (_, i) => ({ id: i + 1, slug: `g${i + 1}`, name: `组${i + 1}`, role: "member" }));
        res.end(JSON.stringify({ groups }));
      } else if (req.url === "/api/device/register") {
        seen.register = { body: JSON.parse(body), auth: req.headers.authorization };
        res.end(JSON.stringify({
          deviceId: "dev-t", deviceToken: "ldk_t", syncEnabled: true,
          group: { id: 1, slug: "g1", name: "组1" }, account: { displayName: "张三", email: "z@x.com" },
        }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "NOT_FOUND", message: "?" }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen });
    });
  });
}

/** 模拟浏览器：从打开的 /cli-login URL 里取 callback+state，直接回调交付 ticket。 */
function actAsBrowser(openedUrl: string): void {
  const u = new URL(openedUrl);
  const callback = u.searchParams.get("callback")!;
  const state = u.searchParams.get("state")!;
  expect(u.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/); // snake_case 参数
  void fetch(`${callback}?ticket=tk-1&state=${encodeURIComponent(state)}`);
}

let hub: Awaited<ReturnType<typeof fakeHub>> | null = null;
afterEach(() => hub?.server.close());

describe("LoginFlow", () => {
  it("单组直落：完成 exchange → groups → register", async () => {
    hub = await fakeHub(1);
    const phases: LoginState[] = [];
    const flow = new LoginFlow({
      hubUrl: hub.url, hostname: "WIN-01", wslDistro: "Ubuntu", log,
      openBrowser: (url) => setTimeout(() => actAsBrowser(url), 50),
      onPhase: (s) => phases.push(s),
    });
    const out = await flow.run();
    expect(out.deviceToken).toBe("ldk_t");
    expect(out.group.slug).toBe("g1");
    expect((hub.seen.exchange as { ticket: string }).ticket).toBe("tk-1");
    expect(hub.seen.groupsAuth).toBe("Bearer lds_test");
    const reg = hub.seen.register as { body: Record<string, unknown> };
    expect(reg.body.hostname).toBe("WIN-01");
    expect(reg.body.wslDistro).toBe("Ubuntu");
    expect(reg.body.groupId).toBe(1);
    expect(phases.some((p) => p.phase === "waiting_browser")).toBe(true);
  });

  it("多组：进入 select_group，chooseGroup 后完成", async () => {
    hub = await fakeHub(3);
    const phases: LoginState[] = [];
    const flow = new LoginFlow({
      hubUrl: hub.url, hostname: "W", wslDistro: "U", log,
      openBrowser: (url) => setTimeout(() => actAsBrowser(url), 50),
      onPhase: (s) => {
        phases.push(s);
        if (s.phase === "select_group") setTimeout(() => flow.chooseGroup(2), 20);
      },
    });
    await flow.run();
    const sel = phases.find((p) => p.phase === "select_group");
    expect(sel?.groups).toHaveLength(3);
  });

  it("回调 state 不匹配被拒绝（防 CSRF）", async () => {
    hub = await fakeHub(1);
    const flow = new LoginFlow({
      hubUrl: hub.url, hostname: "W", wslDistro: "U", log,
      openBrowser: (url) => {
        const cb = new URL(url).searchParams.get("callback")!;
        setTimeout(async () => {
          const res = await fetch(`${cb}?ticket=tk-1&state=WRONG`);
          expect(res.status).toBe(400);
          flow.cancel(); // 结束用例
        }, 50);
      },
      onPhase: () => {},
    });
    await expect(flow.run()).rejects.toThrow();
  });

  it("零组：明确报错", async () => {
    hub = await fakeHub(0);
    const flow = new LoginFlow({
      hubUrl: hub.url, hostname: "W", wslDistro: "U", log,
      openBrowser: (url) => setTimeout(() => actAsBrowser(url), 50),
      onPhase: () => {},
    });
    await expect(flow.run()).rejects.toThrow(/尚未归属任何分组/);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run src/main/pkce.test.ts src/main/auth.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 pkce.ts**

```ts
/** RFC 7636 PKCE（S256）。verifier 只驻留 main 内存。 */
import { createHash, randomBytes } from "node:crypto";

export function genVerifier(): string {
  return randomBytes(32).toString("base64url"); // 43 字符
}

export function challengeOf(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function genState(): string {
  return randomBytes(16).toString("base64url");
}
```

- [ ] **Step 4: 实现 auth.ts**

```ts
/**
 * 浏览器回环 + PKCE 登录与设备登记（块四 §4.1-§4.3）。
 * session_token 仅本类内存，run() 返回后即不可达；调用方拿 RegisterOutcome
 * 交 daemon adopt_device 后必须丢弃引用。
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { DeviceGroupOption, LoginState } from "@shared/contract";
import type { Logger } from "./log";
import { challengeOf, genState, genVerifier } from "./pkce";

export interface RegisterOutcome {
  serverUrl: string;
  deviceId: string;
  deviceToken: string;
  syncEnabled: boolean;
  group: { id: number; slug: string; name: string };
  account: { displayName: string; email: string };
}

export interface LoginFlowDeps {
  hubUrl: string;
  hostname: string;
  wslDistro: string;
  log: Logger;
  openBrowser(url: string): void;
  onPhase(s: LoginState): void;
}

const FLOW_TIMEOUT_MS = 5 * 60 * 1000;
const PORT_MIN = 32768;
const PORT_MAX = 60999;

class FlowError extends Error {}

async function fetchJson<T>(url: string, init: RequestInit, log: Logger): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const e = JSON.parse(text) as { message?: string; error?: string };
      msg = e.message ?? e.error ?? msg;
    } catch {
      /* 非 JSON 错误体 */
    }
    log.warn("hub 请求失败", { url: new URL(url).pathname, status: res.status, msg });
    throw new FlowError(msg);
  }
  return JSON.parse(text) as T;
}

export class LoginFlow {
  private server: Server | null = null;
  private cancelled = false;
  private groupResolve: ((id: number) => void) | null = null;
  private cancelReject: ((e: Error) => void) | null = null;
  private log: Logger;

  constructor(private deps: LoginFlowDeps) {
    this.log = deps.log.child("auth");
  }

  cancel(): void {
    this.cancelled = true;
    this.cancelReject?.(new FlowError("登录已取消"));
    this.cleanup();
  }

  chooseGroup(groupId: number): void {
    this.groupResolve?.(groupId);
  }

  private cleanup(): void {
    this.server?.close();
    this.server = null;
  }

  private startLoopback(state: string): Promise<{ port: number; ticket: Promise<string> }> {
    let resolveTicket!: (t: string) => void;
    let rejectTicket!: (e: Error) => void;
    const ticket = new Promise<string>((res, rej) => {
      resolveTicket = res;
      rejectTicket = rej;
    });
    this.cancelReject = rejectTicket;
    setTimeout(() => rejectTicket(new FlowError("登录超时（5 分钟），请重试")), FLOW_TIMEOUT_MS);

    const server = createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname !== "/cb") {
        res.statusCode = 404;
        res.end();
        return;
      }
      if (u.searchParams.get("state") !== state || !u.searchParams.get("ticket")) {
        this.log.warn("回调 state 校验失败");
        res.statusCode = 400;
        res.end("state mismatch");
        return;
      }
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end("<html><body style='font-family:sans-serif'><h3>授权完成</h3><p>请返回 Leycode 客户端。此页面可以关闭。</p></body></html>");
      resolveTicket(u.searchParams.get("ticket")!);
    });
    this.server = server;

    const tryListen = (attempt: number): Promise<number> =>
      new Promise((resolve, reject) => {
        const port = PORT_MIN + Math.floor(Math.random() * (PORT_MAX - PORT_MIN + 1));
        server.once("error", (err) => {
          this.log.warn("loopback 端口占用", { port, attempt, err: String(err) });
          if (attempt >= 3) reject(new FlowError("本机回环端口不可用，请关闭其他 Leycode 实例后重试"));
          else resolve(tryListen(attempt + 1));
        });
        server.listen(port, "127.0.0.1", () => resolve(port));
      });
    return tryListen(1).then((port) => ({ port, ticket }));
  }

  async run(): Promise<RegisterOutcome> {
    const { hubUrl, hostname, wslDistro } = this.deps;
    const verifier = genVerifier();
    const state = genState();
    try {
      const { port, ticket } = await this.startLoopback(state);
      const loginUrl =
        `${hubUrl.replace(/\/$/, "")}/cli-login?callback=${encodeURIComponent(`http://127.0.0.1:${port}/cb`)}` +
        `&code_challenge=${challengeOf(verifier)}&state=${encodeURIComponent(state)}`;
      this.log.info("打开浏览器授权", { port });
      this.deps.onPhase({ phase: "waiting_browser" });
      this.deps.openBrowser(loginUrl);

      const gotTicket = await ticket;
      this.log.info("收到回调 ticket");

      const ex = await fetchJson<{ sessionToken: string; account: { displayName: string; email: string } }>(
        `${hubUrl}/api/device/auth/exchange`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: gotTicket, codeVerifier: verifier }) },
        this.log,
      );
      const auth = { Authorization: `Bearer ${ex.sessionToken}` };
      this.log.info("exchange 成功", { account: ex.account.email });

      const { groups } = await fetchJson<{ groups: DeviceGroupOption[] }>(`${hubUrl}/api/device/me/groups`, { headers: auth }, this.log);
      let groupId: number;
      if (groups.length === 0) {
        throw new FlowError("你尚未归属任何分组，请联系管理员分配后重试");
      } else if (groups.length === 1) {
        groupId = groups[0].id;
      } else {
        this.deps.onPhase({ phase: "select_group", groups });
        groupId = await new Promise<number>((resolve, reject) => {
          this.groupResolve = resolve;
          this.cancelReject = reject;
        });
      }
      if (this.cancelled) throw new FlowError("登录已取消");

      this.deps.onPhase({ phase: "registering" });
      const reg = await fetchJson<{
        deviceId: string;
        deviceToken: string;
        syncEnabled: boolean;
        group: { id: number; slug: string; name: string };
        account: { displayName: string; email: string };
      }>(
        `${hubUrl}/api/device/register`,
        {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ hostname, wslDistro, agentKinds: ["claude"], groupId }),
        },
        this.log,
      );
      this.log.info("设备登记完成", { deviceId: reg.deviceId, group: reg.group.slug });
      this.deps.onPhase({ phase: "done" });
      return { serverUrl: hubUrl, ...reg };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.onPhase({ phase: "error", error: message });
      throw err;
    } finally {
      this.cleanup(); // session_token/verifier 随作用域消亡
    }
  }
}
```

- [ ] **Step 5: 跑测试通过**

Run: `npx vitest run src/main/pkce.test.ts src/main/auth.test.ts`
Expected: PASS（6 个用例）

- [ ] **Step 6: Commit**

```bash
git add src/main/pkce.ts src/main/auth.ts src/main/pkce.test.ts src/main/auth.test.ts
git commit -m "feat(shell): 浏览器回环 + PKCE 登录与设备登记（loopback/state 校验/选组/5min 超时）"
```
