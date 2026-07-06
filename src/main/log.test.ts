// @vitest-environment node
import { describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, redactFields } from "./log";

const tmp = () => mkdtempSync(join(tmpdir(), "leylog-"));

describe("log", () => {
  it("写 JSONL 行并含 scope 与字段", () => {
    const dir = tmp();
    const log = createLogger(dir);
    log.child("wsl").info("探测完成", { distro: "Ubuntu" });
    log.close();
    const files = readdirSync(dir).filter((f) => f.startsWith("main-"));
    expect(files).toHaveLength(1);
    const line = JSON.parse(readFileSync(join(dir, files[0]), "utf8").trim().split("\n")[0]);
    expect(line.msg).toBe("探测完成");
    expect(line.scope).toBe("wsl");
    expect(line.distro).toBe("Ubuntu");
    expect(line.level).toBe("info");
    expect(typeof line.ts).toBe("string");
  });

  it("token 类字段脱敏", () => {
    expect(redactFields({ deviceToken: "ldk_x", newapiToken: "sk-1", ok: "y" })).toEqual({
      deviceToken: "«redacted»",
      newapiToken: "«redacted»",
      ok: "y",
    });
  });

  it("清理 14 天前旧日志", () => {
    const dir = tmp();
    writeFileSync(join(dir, "main-2020-01-01.log"), "old");
    createLogger(dir).close();
    expect(readdirSync(dir)).not.toContain("main-2020-01-01.log");
  });
});
