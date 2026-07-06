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
