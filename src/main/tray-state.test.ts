// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { DaemonProcStatus, DaemonSnapshot } from "@shared/contract";
import { trayStateOf } from "./tray";
import { shouldNotify } from "./notify";
import { Timeline } from "./timeline";

const proc = (over: Partial<DaemonProcStatus> = {}): DaemonProcStatus =>
  ({ running: true, restarting: false, failures: 0, daemonVersion: "x", ...over });
const snap = (over: Partial<DaemonSnapshot> = {}): DaemonSnapshot =>
  ({
    daemonVersion: "x", loggedIn: true, serverUrl: "", deviceId: "d", account: null, group: null,
    syncEnabled: true, initialApplyConfirmed: true, bindings: [], projectPaths: {}, profileProjects: {},
    lastApply: { base: null, groups: {} }, pendingScopes: {}, failedFolders: {}, mappingInProgress: [],
    lastSeenEtag: "", lastPollAt: "", basePending: false, baseDisabled: false,
    configAvailable: false, offline: false, authInvalid: false, lastError: "",
    ...over,
  }) as DaemonSnapshot;

describe("trayStateOf", () => {
  it("正常态", () => expect(trayStateOf(snap(), proc())).toBe("normal"));
  it("有新配置/待选文件夹 → attention", () => {
    expect(trayStateOf(snap({ configAvailable: true }), proc())).toBe("attention");
    expect(trayStateOf(snap({ pendingScopes: { "11": ["api"] } }), proc())).toBe("attention");
  });
  it("鉴权失效/apply 失败/daemon 不可用 → error（优先于 attention）", () => {
    expect(trayStateOf(snap({ authInvalid: true, configAvailable: true }), proc())).toBe("error");
    expect(trayStateOf(snap({ failedFolders: { k: "x" } }), proc())).toBe("error");
    expect(trayStateOf(snap(), proc({ running: false, failures: 5 }))).toBe("error");
  });
  it("快照缺席（daemon 启动中）→ normal", () => expect(trayStateOf(null, proc())).toBe("normal"));
});

describe("shouldNotify", () => {
  it("important 级只放重要类", () => {
    expect(shouldNotify("important", "apply_fail")).toBe(true);
    expect(shouldNotify("important", "config_available")).toBe(false);
  });
  it("silent 全禁、all 全放", () => {
    expect(shouldNotify("silent", "auth_invalid")).toBe(false);
    expect(shouldNotify("all", "binding_removed")).toBe(true);
  });
});

describe("Timeline", () => {
  it("环形 50 条、新在前", () => {
    const t = new Timeline();
    for (let i = 0; i < 60; i++) t.push("info", `t${i}`, "");
    const list = t.list();
    expect(list).toHaveLength(50);
    expect(list[0].title).toBe("t59");
    expect(list[0].id).toBeGreaterThan(list[1].id);
  });
});
