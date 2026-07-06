// @vitest-environment node
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, SettingsStore } from "./settings";

const file = () => join(mkdtempSync(join(tmpdir(), "leyset-")), "settings.json");

describe("settings", () => {
  it("缺文件时给默认值", () => {
    const s = new SettingsStore(file());
    expect(s.get()).toEqual(DEFAULT_SETTINGS);
  });

  it("set 持久化并可重新读回", () => {
    const f = file();
    new SettingsStore(f).set({ hubUrl: "https://hub.example.com", notifyLevel: "important" });
    const again = new SettingsStore(f).get();
    expect(again.hubUrl).toBe("https://hub.example.com");
    expect(again.notifyLevel).toBe("important");
    expect(again.closeBehavior).toBe(DEFAULT_SETTINGS.closeBehavior);
  });

  it("坏文件回退默认值不抛异常", () => {
    const f = file();
    writeFileSync(f, "{broken");
    expect(new SettingsStore(f).get()).toEqual(DEFAULT_SETTINGS);
  });
});
