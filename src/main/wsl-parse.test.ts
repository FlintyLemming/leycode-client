// @vitest-environment node
import { describe, expect, it } from "vitest";
import { decodeWslOutput, parseDaemonVersion, parseWslList } from "./wsl-parse";

const listText = [
  "  NAME            STATE           VERSION",
  "* Ubuntu-22.04    Running         2",
  "  Debian          Stopped         2",
  "",
].join("\r\n");

describe("decodeWslOutput", () => {
  it("解 UTF-16LE（wsl.exe 默认输出）", () => {
    expect(decodeWslOutput(Buffer.from(listText, "utf16le"))).toContain("Ubuntu-22.04");
  });
  it("解带 BOM 的 UTF-16LE", () => {
    const withBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hi", "utf16le")]);
    expect(decodeWslOutput(withBom)).toBe("hi");
  });
  it("解 UTF-8（WSL_UTF8=1 生效时）", () => {
    expect(decodeWslOutput(Buffer.from("Ubuntu 中文", "utf8"))).toBe("Ubuntu 中文");
  });
});

describe("parseWslList", () => {
  it("解析星号默认发行版与列", () => {
    const ds = parseWslList(listText.replace(/\r/g, ""));
    expect(ds).toHaveLength(2);
    expect(ds[0]).toEqual({ name: "Ubuntu-22.04", state: "Running", version: "2", isDefault: true });
    expect(ds[1].isDefault).toBe(false);
  });
  it("容忍本地化表头与 \\r 与残留 NUL", () => {
    const zh = "  名称    状态    版本\n* Ubuntu  Running  2 \r\n";
    const ds = parseWslList(zh);
    expect(ds[0].name).toBe("Ubuntu");
  });
  it("空输出返回空数组", () => {
    expect(parseWslList("")).toEqual([]);
  });
});

describe("parseDaemonVersion", () => {
  it("解析 leycode-daemon x.y.z", () => {
    expect(parseDaemonVersion("leycode-daemon 0.2.0\n")).toBe("0.2.0");
  });
  it("非预期输出返回空串", () => {
    expect(parseDaemonVersion("command not found")).toBe("");
  });
});
