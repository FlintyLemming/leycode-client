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
