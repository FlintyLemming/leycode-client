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
