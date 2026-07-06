# Leycode Electron 壳 Plan · Part 2/6 — Task S3–S4（日志/设置/WSL）

> 本文件是该实现计划的一部分。全局约束、契约附录与任务索引见 [00-overview.md](00-overview.md)——执行任何任务前先读它。任务按编号顺序执行。

### Task S3: main 文件日志 + 本机设置存储

**Files:**
- Create: `src/main/log.ts`
- Create: `src/main/settings.ts`
- Test: `src/main/log.test.ts`
- Test: `src/main/settings.test.ts`

**Interfaces:**
- Produces:
  - `createLogger(dir: string, opts?: { mirrorConsole?: boolean }): Logger`；`Logger = { debug/info/warn/error(msg: string, fields?: Record<string, unknown>): void; child(scope: string): Logger; close(): void }`
  - `redactFields(fields)`（key 匹配 `/token|secret|password/i` 的值 → `"«redacted»"`；导出供测试）
  - `SettingsStore`：`constructor(file: string)`、`get(): LocalSettings`、`set(patch: Partial<LocalSettings>): LocalSettings`（写盘）；`DEFAULT_SETTINGS`
- Consumes: S2 `LocalSettings`。
- 两个文件都不 import electron（路径由调用方注入）——vitest node 环境直接可测。

- [ ] **Step 1: 写失败测试**

`src/main/log.test.ts`：

```ts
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
```

`src/main/settings.test.ts`：

```ts
// @vitest-environment node
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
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
    require("node:fs").writeFileSync(f, "{broken");
    expect(new SettingsStore(f).get()).toEqual(DEFAULT_SETTINGS);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run src/main/log.test.ts src/main/settings.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 log.ts**

```ts
/**
 * main 进程文件日志（JSON lines、按日、保留 14 天）。
 * 排障约束：无 Windows 测试环境，日志是唯一现场——宁多勿少；
 * token/secret 类字段值一律脱敏。
 */
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const KEEP_DAYS = 14;
const REDACT_KEY = /token|secret|password/i;

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(scope: string): Logger;
  close(): void;
}

export function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = REDACT_KEY.test(k) ? "«redacted»" : v;
  }
  return out;
}

function prune(dir: string): void {
  const cutoff = Date.now() - KEEP_DAYS * 24 * 3600 * 1000;
  for (const f of readdirSync(dir)) {
    const m = /^main-(\d{4})-(\d{2})-(\d{2})\.log$/.exec(f);
    if (!m) continue;
    if (new Date(`${m[1]}-${m[2]}-${m[3]}`).getTime() < cutoff) {
      try {
        unlinkSync(join(dir, f));
      } catch {
        /* 清理失败不致命 */
      }
    }
  }
}

export function createLogger(dir: string, opts: { mirrorConsole?: boolean } = {}): Logger {
  mkdirSync(dir, { recursive: true });
  prune(dir);
  const file = join(dir, `main-${new Date().toISOString().slice(0, 10)}.log`);

  const write = (level: string, scope: string, msg: string, fields?: Record<string, unknown>) => {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      ...(scope ? { scope } : {}),
      msg,
      ...(fields ? redactFields(fields) : {}),
    });
    try {
      appendFileSync(file, line + "\n");
    } catch {
      /* 磁盘异常时不拖垮主流程 */
    }
    if (opts.mirrorConsole) {
      // eslint-disable-next-line no-console
      console.log(line);
    }
  };

  const make = (scope: string): Logger => ({
    debug: (m, f) => write("debug", scope, m, f),
    info: (m, f) => write("info", scope, m, f),
    warn: (m, f) => write("warn", scope, m, f),
    error: (m, f) => write("error", scope, m, f),
    child: (s) => make(scope ? `${scope}.${s}` : s),
    close: () => {},
  });
  return make("");
}
```

- [ ] **Step 4: 实现 settings.ts**

```ts
/** 本机设置（Windows 侧 userData/settings.json）——只存非机密。 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { LocalSettings } from "@shared/contract";

export const DEFAULT_SETTINGS: LocalSettings = {
  hubUrl: "http://127.0.0.1:3000", // 开发默认 = hub dev 端口；正式环境登录页可改
  autoLaunch: false,
  closeBehavior: "minimize",
  notifyLevel: "all",
};

export class SettingsStore {
  private current: LocalSettings;

  constructor(private file: string) {
    this.current = { ...DEFAULT_SETTINGS };
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<LocalSettings>;
      this.current = { ...DEFAULT_SETTINGS, ...parsed };
    } catch {
      /* 缺文件或坏文件 → 默认值 */
    }
  }

  get(): LocalSettings {
    return { ...this.current };
  }

  set(patch: Partial<LocalSettings>): LocalSettings {
    this.current = { ...this.current, ...patch };
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.current, null, 2));
    renameSync(tmp, this.file);
    return this.get();
  }
}
```

- [ ] **Step 5: 跑测试通过**

Run: `npx vitest run src/main/log.test.ts src/main/settings.test.ts`
Expected: PASS（6 个用例）

- [ ] **Step 6: Commit**

```bash
git add src/main/log.ts src/main/settings.ts src/main/log.test.ts src/main/settings.test.ts
git commit -m "feat(shell): main 文件日志（JSONL/脱敏/14 天）与本机设置存储"
```

---

### Task S4: WSL 探测、路径转换与 daemon 部署

**Files:**
- Create: `src/main/wsl-parse.ts`（纯函数，可测）
- Create: `src/main/wsl.ts`
- Test: `src/main/wsl-parse.test.ts`

**Interfaces:**
- Produces:
  - `wsl-parse.ts`：`decodeWslOutput(buf: Buffer): string`、`parseWslList(text: string): WslDistro[]`（`WslDistro{name, state, version, isDefault}`）、`parseDaemonVersion(stdout: string): string`
  - `wsl.ts`：`runWsl(args: string[], log: Logger, timeoutMs?): Promise<{code, stdout, stderr}>`、`detectWsl(log): Promise<WslStatus>`、`winToWslPath(winPath, log): Promise<string>`、`deployDaemon(appVersion, resourcePath, log): Promise<{deployed: boolean; version: string}>`、`daemonSpawnArgs(home: string): string[]`、`daemonBinName = "leycode-daemon-linux-x64"`
- Consumes: S2 `WslStatus`、S3 `Logger`。
- **环境假设**（Task S1 探针验证；文件头注释同款）：`WSL_UTF8=1` 可用；默认发行版在 `wsl -l -v` 星号行；`wslpath -u` 支持盘符与 `\\wsl$` UNC；`install -m 0755` 可用。
- macOS 开发模式：`process.platform !== "win32"` 时 `detectWsl` 直接返回 `{ok:false, error:"当前系统不是 Windows（开发模式）"}`——UI 走 WSL 缺失引导页，不 crash。

- [ ] **Step 1: 写失败测试**

`src/main/wsl-parse.test.ts`：

```ts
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
    const zh = "  名称    状态    版本\n* Ubuntu  Running  2 \r\n";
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run src/main/wsl-parse.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 wsl-parse.ts**

```ts
/** wsl.exe 输出的解码与解析（纯函数）。编码假设见 docs/win-probe.md。 */

export interface WslDistro {
  name: string;
  state: string;
  version: string;
  isDefault: boolean;
}

/** wsl.exe 默认输出 UTF-16LE；WSL_UTF8=1 时为 UTF-8。启发式判别双支持。 */
export function decodeWslOutput(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  const n = Math.min(buf.length, 256);
  let zeros = 0;
  for (let i = 1; i < n; i += 2) {
    if (buf[i] === 0) zeros++;
  }
  if (n >= 4 && zeros > n / 4) {
    return buf.toString("utf16le");
  }
  return buf.toString("utf8");
}

export function parseWslList(text: string): WslDistro[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\u0000/g, ""))
    .filter((l) => l.trim().length > 0);
  const out: WslDistro[] = [];
  for (const line of lines.slice(1)) { // 首行是表头（可能本地化，无法按词匹配）
    const isDefault = line.trimStart().startsWith("*");
    const cols = line.replace("*", " ").trim().split(/\s+/);
    if (!cols[0]) continue;
    out.push({ name: cols[0], state: cols[1] ?? "", version: cols[2] ?? "", isDefault });
  }
  return out;
}

export function parseDaemonVersion(stdout: string): string {
  const m = /^leycode-daemon\s+(\S+)/.exec(stdout.trim());
  return m ? m[1] : "";
}
```

- [ ] **Step 4: 跑测试通过**

Run: `npx vitest run src/main/wsl-parse.test.ts`
Expected: PASS（8 个用例）

- [ ] **Step 5: 实现 wsl.ts**

```ts
/**
 * WSL 探测 / 路径转换 / daemon 部署（设计 §4.1 步骤 2-3）。
 * 环境假设（探针验证项，见 docs/win-probe.md）：
 *  A1: WSL_UTF8=1 使 wsl.exe 输出 UTF-8（不生效也有 utf16 解码兜底）
 *  A2: 默认发行版 = `wsl -l -v` 星号行
 *  A3: `wslpath -u` 支持盘符路径与 \\wsl$ UNC
 *  A4: `install -m 0755` 在默认发行版可用
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { app } from "electron";
import type { WslStatus } from "@shared/contract";
import type { Logger } from "./log";
import { decodeWslOutput, parseDaemonVersion, parseWslList } from "./wsl-parse";

export const daemonBinName = "leycode-daemon-linux-x64";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function runWsl(args: string[], log: Logger, timeoutMs = 15000): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      "wsl.exe",
      args,
      {
        encoding: "buffer",
        timeout: timeoutMs,
        windowsHide: true,
        env: { ...process.env, WSL_UTF8: "1" },
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const res: RunResult = {
          code: err ? (typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : -1) : 0,
          stdout: decodeWslOutput(stdout as unknown as Buffer),
          stderr: decodeWslOutput(stderr as unknown as Buffer),
        };
        log.debug("wsl.exe 调用", {
          args,
          code: res.code,
          stdout: res.stdout.slice(0, 500),
          stderr: res.stderr.slice(0, 500),
          err: err ? String(err) : "",
        });
        resolve(res);
      },
    );
  });
}

export async function detectWsl(log: Logger): Promise<WslStatus> {
  if (process.platform !== "win32") {
    return { ok: false, distro: "", home: "", error: "当前系统不是 Windows（开发模式下仅可查看引导页）" };
  }
  const list = await runWsl(["-l", "-v"], log);
  if (list.code !== 0) {
    return { ok: false, distro: "", home: "", error: `未检测到可用的 WSL（退出码 ${list.code}）。${(list.stderr || list.stdout).trim()}` };
  }
  const distros = parseWslList(list.stdout);
  const def = distros.find((d) => d.isDefault) ?? distros[0];
  if (!def) {
    return { ok: false, distro: "", home: "", error: "未找到任何 WSL 发行版，请先安装（wsl --install）" };
  }
  const home = await runWsl(["--exec", "/bin/sh", "-c", 'printf %s "$HOME"'], log);
  const homePath = home.stdout.trim();
  if (home.code !== 0 || !homePath.startsWith("/")) {
    return { ok: false, distro: def.name, home: "", error: `无法获取 WSL 用户 home（退出码 ${home.code}）` };
  }
  log.info("WSL 探测成功", { distro: def.name, home: homePath });
  return { ok: true, distro: def.name, home: homePath, error: "" };
}

export async function winToWslPath(winPath: string, log: Logger): Promise<string> {
  const res = await runWsl(["-e", "wslpath", "-u", winPath], log);
  const p = res.stdout.trim();
  if (res.code !== 0 || !p.startsWith("/")) {
    throw new Error(`路径无法转换为 WSL 路径: ${winPath}（${(res.stderr || res.stdout).trim()}）`);
  }
  return p;
}

export function daemonResourcePath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "daemon", daemonBinName)
    : join(app.getAppPath(), "resources", "daemon", daemonBinName);
}

const daemonTarget = "~/.leycode/bin/leycode-daemon";

export async function deployDaemon(
  appVersion: string,
  home: string,
  log: Logger,
): Promise<{ deployed: boolean; version: string }> {
  const abs = `${home}/.leycode/bin/leycode-daemon`;
  const cur = await runWsl(["--exec", abs, "--version"], log);
  const curVer = cur.code === 0 ? parseDaemonVersion(cur.stdout) : "";
  if (curVer === appVersion) {
    log.info("daemon 版本一致，跳过部署", { version: curVer });
    return { deployed: false, version: curVer };
  }
  const srcWsl = await winToWslPath(daemonResourcePath(), log);
  const inst = await runWsl(
    ["-e", "sh", "-c", `mkdir -p ~/.leycode/bin && install -m 0755 '${srcWsl.replace(/'/g, `'\\''`)}' ${daemonTarget}`],
    log,
    60000,
  );
  if (inst.code !== 0) {
    throw new Error(`daemon 部署失败（退出码 ${inst.code}）: ${(inst.stderr || inst.stdout).trim()}`);
  }
  log.info("daemon 已部署", { from: curVer || "（无）", to: appVersion });
  return { deployed: true, version: appVersion };
}

export function daemonSpawnArgs(home: string): string[] {
  return ["--exec", `${home}/.leycode/bin/leycode-daemon`, "--stdio"];
}
```

- [ ] **Step 6: typecheck + 全测**

Run: `npm run typecheck && npx vitest run src/main/`
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add src/main/wsl-parse.ts src/main/wsl.ts src/main/wsl-parse.test.ts
git commit -m "feat(shell): WSL 探测/路径转换/daemon 部署（UTF-16 解码启发式 + 假设点注释）"
```
