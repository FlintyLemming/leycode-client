// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { Logger } from "./log";
import type { RunResult } from "./wsl";
import { detectClaudeCli, parseClaudeCliOutput } from "./claude-cli";

const fakeLog = {
  debug() {}, info() {}, warn() {}, error() {},
  child() { return fakeLog; }, close() {},
} as unknown as Logger;

const runnerOf = (res: RunResult) => async () => res;

describe("parseClaudeCliOutput", () => {
  it("解析 path + 版本行", () => {
    const out = parseClaudeCliOutput("/home/u/.local/bin/claude\n2.0.13 (Claude Code)\n");
    expect(out).toEqual({ path: "/home/u/.local/bin/claude", version: "2.0.13" });
  });
  it("版本行缺失 → version 为空但 path 保留", () => {
    expect(parseClaudeCliOutput("/usr/local/bin/claude\n")).toEqual({ path: "/usr/local/bin/claude", version: "" });
  });
  it("版本前有 banner 行也能命中", () => {
    const out = parseClaudeCliOutput("/home/u/.local/bin/claude\nClaude Code CLI\nversion 1.2.3\n");
    expect(out.version).toBe("1.2.3");
  });
  it("path 行里的数字不会被误认成版本", () => {
    const out = parseClaudeCliOutput("/home/u/tools/1.2.3/claude\nno version here\n");
    expect(out).toEqual({ path: "/home/u/tools/1.2.3/claude", version: "" });
  });
  it("空输出", () => {
    expect(parseClaudeCliOutput("")).toEqual({ path: "", version: "" });
  });
});

describe("detectClaudeCli", () => {
  it("退出码 0 → installed + 解析字段", async () => {
    const st = await detectClaudeCli(fakeLog, runnerOf({ code: 0, stdout: "/home/u/.local/bin/claude\n2.0.13 (Claude Code)\n", stderr: "" }));
    expect(st).toEqual({ checking: false, installed: true, version: "2.0.13", path: "/home/u/.local/bin/claude", error: "" });
  });
  it("退出码 1（command -v 未命中）→ 未安装且无 error", async () => {
    const st = await detectClaudeCli(fakeLog, runnerOf({ code: 1, stdout: "", stderr: "" }));
    expect(st.installed).toBe(false);
    expect(st.error).toBe("");
  });
  it("退出码 127 同样按未安装", async () => {
    const st = await detectClaudeCli(fakeLog, runnerOf({ code: 127, stdout: "", stderr: "bash: claude: command not found" }));
    expect(st.installed).toBe(false);
    expect(st.error).toBe("");
  });
  it("退出码 -1（wsl 调用异常/超时）→ error 置位", async () => {
    const st = await detectClaudeCli(fakeLog, runnerOf({ code: -1, stdout: "", stderr: "" }));
    expect(st.installed).toBe(false);
    expect(st.error).toContain("检测失败");
  });
});
