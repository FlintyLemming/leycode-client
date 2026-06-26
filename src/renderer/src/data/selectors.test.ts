import { describe, it, expect } from "vitest";
import { computeAlignment, effectiveProfile, tempDiff } from "./selectors";
import { seedState } from "@shared/seed";
import type { ClientState } from "@shared/types";

const base: ClientState = structuredClone(seedState);

describe("computeAlignment", () => {
  it("落后时返回 behind:N", () => {
    const s: ClientState = {
      ...base,
      daemon: { ...base.daemon, appliedRevision: 41, latestRemoteRevision: 42 },
    };
    const a = computeAlignment(s);
    expect(a).toEqual({ kind: "behind", by: 1 });
  });

  it("对齐时返回 aligned", () => {
    const s: ClientState = {
      ...base,
      daemon: { ...base.daemon, appliedRevision: 42, latestRemoteRevision: 42 },
    };
    expect(computeAlignment(s)).toEqual({ kind: "aligned" });
  });

  it("本机超过远端时返回 drift", () => {
    const s: ClientState = {
      ...base,
      daemon: { ...base.daemon, appliedRevision: 43, latestRemoteRevision: 42 },
    };
    expect(computeAlignment(s)).toEqual({ kind: "drift" });
  });
});

describe("effectiveProfile", () => {
  it("无 tempOverrides 时返回 base", () => {
    expect(effectiveProfile(base)).toEqual(base.activeProfile);
  });

  it("有 systemPromptAppend 覆盖时合并", () => {
    const s: ClientState = {
      ...base,
      tempOverrides: { systemPromptAppend: "覆盖的 prompt" },
    };
    expect(effectiveProfile(s).systemPromptAppend).toBe("覆盖的 prompt");
    // 其余字段不变
    expect(effectiveProfile(s).models).toEqual(base.activeProfile.models);
  });

  it("有 policy 覆盖时合并 policy", () => {
    const s: ClientState = {
      ...base,
      tempOverrides: { policy: { disallowedTools: ["WebSearch"], permissionDeny: [] } },
    };
    expect(effectiveProfile(s).policy.disallowedTools).toEqual(["WebSearch"]);
  });
});

describe("tempDiff", () => {
  it("无覆盖时返回空对象", () => {
    expect(tempDiff(base)).toEqual({});
  });

  it("有差异字段被标记 changed", () => {
    const s: ClientState = {
      ...base,
      tempOverrides: {
        systemPromptAppend: base.activeProfile.systemPromptAppend + " 添加",
        policy: { ...base.activeProfile.policy, disallowedTools: ["WebSearch"] },
      },
    };
    const d = tempDiff(s);
    expect(d.systemPromptAppend).toBe("changed");
    expect(d.policy).toBe("changed");
  });
});
