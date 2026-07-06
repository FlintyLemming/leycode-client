import { describe, expect, it } from "vitest";
import type { SnapProject } from "@shared/contract";
import { conflictOf, wizardReady } from "./config-logic";

const p = (slug: string, enabled = true): SnapProject => ({ slug, name: slug, targetHint: "", enabled });

describe("wizardReady", () => {
  it("全部 enabled 项目 ≥1 文件夹才就绪", () => {
    expect(wizardReady([p("a"), p("b")], { a: ["/r/a"] })).toBe(false);
    expect(wizardReady([p("a"), p("b")], { a: ["/r/a"], b: ["/r/b"] })).toBe(true);
  });
  it("disabled 项目不参与", () => {
    expect(wizardReady([p("a"), p("off", false)], { a: ["/r/a"] })).toBe(true);
  });
  it("零项目（暂停下发）也可就绪", () => {
    expect(wizardReady([], {})).toBe(true);
  });
});

describe("conflictOf", () => {
  const existing = { "11:a": ["/r/a"], "12:x": ["/r/x"] };
  it("与其他配置集×项目冲突", () => {
    expect(conflictOf("/r/x", existing, "11:b")).toBe("12:x");
  });
  it("自身 key 不算冲突", () => {
    expect(conflictOf("/r/a", existing, "11:a")).toBeNull();
  });
  it("无冲突", () => {
    expect(conflictOf("/r/new", existing, "11:b")).toBeNull();
  });
});
