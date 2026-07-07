import { describe, expect, it } from "vitest";
import type { DaemonSnapshot } from "@shared/contract";
import type { SnapAnnouncement } from "@shared/contract";
import { folderCountOf, profileStatusOf, sortAnnouncements } from "./home-selectors";

const base = {
  daemonVersion: "x", loggedIn: true, serverUrl: "", deviceId: "d", account: null, group: null,
  syncEnabled: true, initialApplyConfirmed: true, bindings: [{ profileId: 11, tool: "claude", name: "支付", slug: "pay" }],
  projectPaths: { "11:a": ["/r/a"], "11:b": ["/r/b", "/r/b2"], "12:x": ["/r/x"] },
  profileProjects: {}, lastApply: { base: null, groups: {} }, pendingScopes: {}, failedFolders: {},
  mappingInProgress: [], lastSeenEtag: "", lastPollAt: "", basePending: false, baseDisabled: false,
  configAvailable: false, offline: false, authInvalid: false, lastError: "",
} as unknown as DaemonSnapshot;

describe("profileStatusOf", () => {
  it("failed 优先", () => {
    const s = { ...base, failedFolders: { "11:a|/r/a": "boom" }, pendingScopes: { "11": ["b"] } };
    expect(profileStatusOf(s as DaemonSnapshot, 11).kind).toBe("failed");
  });
  it("mapping > partial > applied > awaiting", () => {
    expect(profileStatusOf({ ...base, mappingInProgress: [11] } as DaemonSnapshot, 11).kind).toBe("mapping");
    expect(profileStatusOf({ ...base, pendingScopes: { "11": ["b"] } } as DaemonSnapshot, 11).kind).toBe("partial");
    expect(
      profileStatusOf({ ...base, lastApply: { base: null, groups: { "11": { revisionId: 1, checksum: "c", appliedAt: "t" } } } } as DaemonSnapshot, 11).kind,
    ).toBe("applied");
    expect(profileStatusOf(base, 11).kind).toBe("awaiting");
  });
});

describe("folderCountOf", () => {
  it("只数本配置集前缀的文件夹", () => {
    expect(folderCountOf(base, 11)).toBe(3);
    expect(folderCountOf(base, 12)).toBe(1);
  });
});

describe("sortAnnouncements", () => {
  const ann = (id: number, level: SnapAnnouncement["level"], publishedAt: string): SnapAnnouncement => ({
    id, level, title: "t", body: "b", publishedAt, expiresAt: null,
  });
  it("critical 置顶，级内按发布时间倒序，不改原数组", () => {
    const list = [ann(1, "info", "2026-07-06"), ann(2, "critical", "2026-07-01"), ann(3, "warn", "2026-07-05"), ann(4, "info", "2026-07-07")];
    expect(sortAnnouncements(list).map((a) => a.id)).toEqual([2, 3, 4, 1]);
    expect(list.map((a) => a.id)).toEqual([1, 2, 3, 4]);
  });
});
