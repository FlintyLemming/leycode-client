import { describe, expect, it } from "vitest";
import type { Bootstrap, DaemonSnapshot, LoginState } from "@shared/contract";
import { derivePhase } from "./derive";

const idle: LoginState = { phase: "idle" };
const boot = (over: Partial<Bootstrap> = {}): Bootstrap => ({
  appVersion: "0.2.0",
  settings: { hubUrl: "http://x", autoLaunch: false, closeBehavior: "minimize", notifyLevel: "all" },
  wsl: { ok: true, distro: "Ubuntu", home: "/home/u", error: "" },
  daemon: { running: true, restarting: false, failures: 0, daemonVersion: "0.2.0" },
  snapshot: null,
  claudeCli: null,
  ...over,
});
const snap = (loggedIn: boolean) => ({ loggedIn } as unknown as DaemonSnapshot);

describe("derivePhase", () => {
  it("无 bridge → no-bridge", () => {
    expect(derivePhase(false, null, null, idle)).toBe("no-bridge");
  });
  it("bootstrap 未回 / wsl 探测中 → booting", () => {
    expect(derivePhase(true, null, null, idle)).toBe("booting");
    expect(derivePhase(true, boot({ wsl: null }), null, idle)).toBe("booting");
  });
  it("wsl 失败 → wsl-missing", () => {
    expect(derivePhase(true, boot({ wsl: { ok: false, distro: "", home: "", error: "x" } }), null, idle)).toBe("wsl-missing");
  });
  it("daemon 连续失败 → daemon-down", () => {
    expect(
      derivePhase(true, boot({ daemon: { running: false, restarting: false, failures: 5, daemonVersion: "" } }), null, idle),
    ).toBe("daemon-down");
  });
  it("登录流程各阶段", () => {
    expect(derivePhase(true, boot(), snap(false), { phase: "waiting_browser" })).toBe("login-flow");
    expect(derivePhase(true, boot(), snap(false), { phase: "select_group", groups: [] })).toBe("select-group");
    expect(derivePhase(true, boot(), snap(false), { phase: "registering" })).toBe("registering");
  });
  it("未登录 → login；已登录 → main", () => {
    expect(derivePhase(true, boot(), snap(false), idle)).toBe("login");
    expect(derivePhase(true, boot(), snap(true), idle)).toBe("main");
  });
});
