# Leycode Electron 壳 Plan · Part 1/6 — Task S1–S2（探针/更名+契约）

> 本文件是该实现计划的一部分。全局约束、契约附录与任务索引见 [00-overview.md](00-overview.md)——执行任何任务前先读它。任务按编号顺序执行。

### Task S1: Windows/WSL 探针脚本（交用户在 Windows 实测）

**Files:**
- Create: `scripts/win-probe.ps1`
- Create: `scripts/win-probe-stdio.mjs`
- Create: `docs/win-probe.md`

**Interfaces:**
- Produces: 两个独立脚本 + 使用说明。用户在 Windows 上运行后把 `leycode-win-probe-report.txt` 与 stdio 脚本的终端输出发回；结果用于确认 S4/S5 的假设（见 docs 中的「验证点 ↔ 代码假设」表）。本任务无自动化测试（目标环境不可及），验收 = 本机 `node --check` 语法通过 + 文档评审。

- [ ] **Step 1: 写 win-probe.ps1**

```powershell
# Leycode Windows/WSL 环境探针
# 运行：powershell -ExecutionPolicy Bypass -File scripts\win-probe.ps1
# 结束后把当前目录生成的 leycode-win-probe-report.txt 全文发回开发者。
$ErrorActionPreference = "Continue"
$report = Join-Path (Get-Location) "leycode-win-probe-report.txt"
"Leycode win-probe $(Get-Date -Format o)" | Out-File $report -Encoding utf8

function Section($name, [scriptblock]$script) {
  "`n===== $name =====" | Out-File $report -Append -Encoding utf8
  Write-Host "probing: $name"
  try { & $script 2>&1 | Out-String | Out-File $report -Append -Encoding utf8 }
  catch { "EXCEPTION: $_" | Out-File $report -Append -Encoding utf8 }
}

Section "os-version" {
  [System.Environment]::OSVersion.VersionString
  (Get-CimInstance Win32_OperatingSystem).Caption
}
Section "wsl --version" { wsl.exe --version }
Section "wsl --status" { wsl.exe --status }

# 关键验证 1：wsl -l -v 默认输出编码（历史上是 UTF-16LE）
Section "wsl -l -v raw bytes (hex, first 96)" {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = "wsl.exe"; $psi.Arguments = "-l -v"
  $psi.RedirectStandardOutput = $true; $psi.UseShellExecute = $false
  $proc = [System.Diagnostics.Process]::Start($psi)
  $ms = New-Object System.IO.MemoryStream
  $proc.StandardOutput.BaseStream.CopyTo($ms); $proc.WaitForExit()
  $bytes = $ms.ToArray()
  "bytes total: $($bytes.Length)"
  if ($bytes.Length -gt 0) {
    ($bytes[0..([Math]::Min(95, $bytes.Length - 1))] | ForEach-Object { $_.ToString("x2") }) -join " "
  }
}

# 关键验证 2：WSL_UTF8=1 是否让输出变 UTF-8（客户端主路径依赖它）
Section "WSL_UTF8=1 wsl -l -v" {
  $env:WSL_UTF8 = "1"
  wsl.exe -l -v
  Remove-Item Env:WSL_UTF8 -ErrorAction SilentlyContinue
}

# 关键验证 3：home 探测（--exec 不经 shell）
Section "wsl --exec sh -c printf HOME" { wsl.exe --exec /bin/sh -c 'printf %s "$HOME"' }
Section "uname -a / -m" { wsl.exe --exec uname -a; wsl.exe --exec uname -m }

# 关键验证 4：路径转换（普通盘符与 \\wsl$ UNC 两种）
Section "wslpath -u C:\Users" { wsl.exe -e wslpath -u "C:\Users" }
Section "wslpath -u UNC(\\wsl$)" {
  $env:WSL_UTF8 = "1"
  $distro = (wsl.exe -l -q | Where-Object { $_.Trim() } | Select-Object -First 1).Trim()
  Remove-Item Env:WSL_UTF8 -ErrorAction SilentlyContinue
  "distro=[$distro]"
  wsl.exe -e wslpath -u "\\wsl$\$distro\home"
}

# 关键验证 5：部署链路（mkdir + install 到 ~/.leycode/bin）
Section "deploy simulation" {
  wsl.exe -e sh -c 'mkdir -p ~/.leycode/bin && echo probe > /tmp/leyprobe && install -m 0755 /tmp/leyprobe ~/.leycode/bin/leyprobe && ls -l ~/.leycode/bin/leyprobe && rm ~/.leycode/bin/leyprobe /tmp/leyprobe && echo DEPLOY_OK'
}

# 关键验证 6：pkill 兜底可用性
Section "pkill availability" { wsl.exe -e sh -c 'command -v pkill && pkill --version 2>&1 | head -1' }

# 关键验证 7：管道回环（编码 + 行尾）
Section "pipe roundtrip via cat" { "hello-中文-123" | wsl.exe --exec cat }

Section "node for stdio probe" { node --version }

Write-Host "`n完成。请把 $report 全文发回。"
```

- [ ] **Step 2: 写 win-probe-stdio.mjs**

```js
// Leycode stdio 行为探针 —— 验证 Electron main 侧 spawn("wsl.exe", ["--exec", ...]) 的关键假设。
// Windows 上运行（需 Node ≥ 18）：node scripts/win-probe-stdio.mjs
// 把终端完整输出发回开发者。
import { spawn } from "node:child_process";

const out = (name, value) => console.log(`[probe] ${name} = ${JSON.stringify(value)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1) JSON-lines 回环：UTF-8 中文按字节原样、行不被改写（\n 不变 \r\n）
{
  const cat = spawn("wsl.exe", ["--exec", "cat"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let buf = Buffer.alloc(0);
  cat.stdout.on("data", (d) => (buf = Buffer.concat([buf, d])));
  const line = JSON.stringify({ id: 1, cmd: "status", note: "中文✓" }) + "\n";
  cat.stdin.write(line, "utf8");
  await sleep(1500);
  out("roundtrip-equal", buf.toString("utf8") === line);
  out("roundtrip-hex-tail", buf.subarray(-4).toString("hex")); // 期望 …0a（无 0d）
  // 2) stdin EOF → 子进程退出（托盘退出即停的机制）
  cat.stdin.end();
  const code = await Promise.race([new Promise((r) => cat.on("exit", r)), sleep(5000).then(() => "TIMEOUT")]);
  out("exit-after-eof", code);
}

// 3) 大行（2MB）不截断（快照可能较大）
{
  const cat = spawn("wsl.exe", ["--exec", "cat"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  let n = 0;
  cat.stdout.on("data", (d) => (n += d.length));
  const big = "x".repeat(2 * 1024 * 1024) + "\n";
  cat.stdin.write(big);
  cat.stdin.end();
  await new Promise((r) => cat.on("exit", r));
  out("bigline-bytes", { sent: big.length, received: n });
}

// 4) kill wsl.exe 包装进程是否连带终止 WSL 内进程（3 秒兜底 pkill 是否必要）
{
  const marker = `leyprobe-${Date.now()}`;
  const sleeper = spawn("wsl.exe", ["--exec", "sh", "-c", `exec sleep 300 #${marker}`], { stdio: "ignore", windowsHide: true });
  await sleep(1500);
  sleeper.kill();
  await sleep(1500);
  const check = spawn("wsl.exe", ["--exec", "sh", "-c", `pgrep -f ${marker} || echo GONE`], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  let res = "";
  check.stdout.on("data", (d) => (res += d.toString()));
  await new Promise((r) => check.on("exit", r));
  out("wsl-process-after-kill", res.trim()); // GONE = kill 会传导；数字 = 需要 pkill 兜底
  spawn("wsl.exe", ["--exec", "sh", "-c", `pkill -f ${marker} || true`], { stdio: "ignore", windowsHide: true });
}

console.log("\n[probe] 全部完成——把以上输出整段发回。");
```

- [ ] **Step 3: 写 docs/win-probe.md**

内容（完整写入，不留 TBD）：

```markdown
# Windows/WSL 探针使用说明

当前开发环境是 macOS，以下两个脚本请在目标 Windows（已装 WSL2 + 默认发行版）上运行，
把输出发回，用于确认客户端 main 进程的环境假设。

## 运行

1. `powershell -ExecutionPolicy Bypass -File scripts\win-probe.ps1`
   → 发回生成的 `leycode-win-probe-report.txt`
2. （装有 Node 时）`node scripts/win-probe-stdio.mjs` → 发回终端完整输出

## 验证点 ↔ 代码假设对照

| 探针段 | 验证的代码假设 | 若结果不符的后备方案 |
|---|---|---|
| `wsl -l -v raw bytes` | 默认输出为 UTF-16LE（奇数位大量 `00`） | `wsl-parse.ts` 的解码启发式已双支持，无需改动 |
| `WSL_UTF8=1 wsl -l -v` | 置该环境变量后输出 UTF-8 | 不支持则完全依赖 utf16 启发式解码（已实现） |
| `printf HOME` | `--exec /bin/sh -c` 可取到 `/home/<u>` 绝对路径 | 改用 `wsl.exe -e sh -lc 'echo $HOME'` |
| `wslpath -u C:\ / UNC` | 目录选择器所选 Windows 路径均可转 WSL 路径 | UNC 不支持则 UI 引导手输 WSL 路径（输入框已有） |
| `deploy simulation` | `mkdir -p` + `install -m 0755` 部署 daemon 可行 | 改 `cp` + `chmod` 两步 |
| `pkill availability` | 3 秒兜底 `pkill` 存在（procps 包） | 改 `kill $(pgrep -f …)` |
| `roundtrip` / `bigline` | stdio 管道按字节透传、不加 \r、不截断 | 若加 \r：daemon 侧 Scanner 需 trim；若截断：分帧改长度前缀（大改，先确认） |
| `exit-after-eof` | 关 stdin → daemon 收 EOF 退出 | 靠 3 秒 pkill 兜底（已实现） |
| `wsl-process-after-kill` | kill wsl.exe 是否传导到 WSL 内进程 | GONE=无需兜底；否则确认 pkill 兜底必要 |

## 报告回传后

对照上表逐项打勾；有不符项时改 `src/main/wsl.ts` / `src/main/daemon.ts` 对应实现（各文件头部注释标注了假设点）。
```

- [ ] **Step 4: 语法自检（本机可做的部分）**

Run: `node --check scripts/win-probe-stdio.mjs && echo OK`
Expected: `OK`（ps1 无法本机跑，人工通读一遍）

- [ ] **Step 5: Commit**

```bash
git add scripts/win-probe.ps1 scripts/win-probe-stdio.mjs docs/win-probe.md
git commit -m "chore: Windows/WSL 探针脚本（编码/路径转换/部署/stdio 行为实测清单）"
```

> **交付动作**：commit 后立即把两个脚本与 docs/win-probe.md 的运行说明交给用户拿去 Windows 跑；后续任务不阻塞等待，结果回传后按对照表修正。

---

### Task S2: 工程更名 + `src/shared/contract.ts`（IPC/快照契约 TS 单一事实源）

**Files:**
- Modify: `package.json`（更名 + 打包元数据）
- Create: `src/shared/contract.ts`

**Interfaces:**
- Produces: 后续所有任务 import 的全部共享类型（`DaemonSnapshot`、`LeycodeApi`、`IPC2` 频道常量、`LocalSettings`、`Bootstrap`、`LoginState`、`TimelineEvent`、`ClientEvents`）。**与 daemon plan 附录 A 逐字段对齐**——改一侧必须同步另一侧。
- Consumes: 无（mock 的 `src/shared/types.ts` 原样保留到 S7 才删除，二者共存不冲突）。

- [ ] **Step 1: package.json 更名**

修改以下字段（其余不动）：

```jsonc
{
  "name": "leycode-client",
  "version": "0.2.0",
  "description": "Leycode 客户端 — 设备接入（Windows + WSL）",
  // build 节：
  "build": {
    "appId": "com.leycode.client",
    "productName": "Leycode",
    // win.artifactName 与 portable.artifactName 均改为：
    //   "Leycode-${version}-portable-${arch}.exe"
  }
}
```

- [ ] **Step 2: 写 contract.ts（完整内容）**

`src/shared/contract.ts`：

```ts
/**
 * main ↔ preload ↔ renderer 的完整契约（TS 侧单一事实源）。
 * daemon 侧对应 Go 结构定义在 daemon/internal/core/snapshot.go，
 * 两侧以《plans/2026-07-05-leycode-daemon/00-overview.md》附录 A 为准，改动必须同步。
 */

// ---------- daemon 快照 ----------

export type ApplyResultKind = "changed" | "noop" | "partial" | "fail";

export interface SnapAccount {
  displayName: string;
  email: string;
}

export interface SnapGroup {
  id: number;
  slug: string;
  name: string;
}

export interface SnapBinding {
  profileId: number;
  tool: "claude";
  name: string;
  slug: string;
}

export interface SnapProject {
  slug: string;
  name: string;
  targetHint: string;
  enabled: boolean;
}

export interface SnapApplied {
  revisionId: number | null;
  checksum: string;
  appliedAt: string;
}

export interface DaemonSnapshot {
  daemonVersion: string;
  loggedIn: boolean;
  serverUrl: string;
  deviceId: string;
  account: SnapAccount | null;
  group: SnapGroup | null;
  syncEnabled: boolean;
  initialApplyConfirmed: boolean;
  bindings: SnapBinding[];
  /** key = "<profileId>:<slug>" */
  projectPaths: Record<string, string[]>;
  /** key = "<profileId>" */
  profileProjects: Record<string, SnapProject[]>;
  lastApply: { base: SnapApplied | null; groups: Record<string, SnapApplied> };
  pendingScopes: Record<string, string[]>;
  /** key = "<profileId|base>:<slug>|<root>" → 错误消息 */
  failedFolders: Record<string, string>;
  mappingInProgress: number[];
  lastSeenEtag: string;
  lastPollAt: string;
  basePending: boolean;
  baseDisabled: boolean;
  configAvailable: boolean;
  offline: boolean;
  authInvalid: boolean;
  lastError: string;
}

export interface DeviceProfileOption {
  id: number;
  name: string;
  slug: string;
  updatedAt: string;
  distributionEnabled: boolean;
  bound: boolean;
}

export interface DeviceGroupOption {
  id: number;
  slug: string;
  name: string;
  role?: string;
}

export interface EnableBindingResult {
  profileId: number;
  name: string;
  slug: string;
  projects: SnapProject[];
  distributionPaused: boolean;
}

// ---------- 本机设置（Windows 侧，非机密） ----------

export interface LocalSettings {
  hubUrl: string;
  autoLaunch: boolean;
  closeBehavior: "minimize" | "quit";
  notifyLevel: "all" | "important" | "silent";
}

// ---------- 引导 / 进程状态 ----------

export interface WslStatus {
  ok: boolean;
  distro: string;
  home: string;
  error: string;
}

export interface DaemonProcStatus {
  running: boolean;
  restarting: boolean;
  /** 连续拉起失败次数（≥5 转错误态） */
  failures: number;
  daemonVersion: string;
}

export interface Bootstrap {
  appVersion: string;
  settings: LocalSettings;
  /** null = 探测进行中 */
  wsl: WslStatus | null;
  daemon: DaemonProcStatus;
  snapshot: DaemonSnapshot | null;
}

// ---------- 登录流程 ----------

export type LoginPhase = "idle" | "waiting_browser" | "select_group" | "registering" | "done" | "error";

export interface LoginState {
  phase: LoginPhase;
  groups?: DeviceGroupOption[];
  error?: string;
}

// ---------- 本地事件时间线（内存 50 条，不持久化） ----------

export interface TimelineEvent {
  id: number;
  at: string; // ISO
  kind: "apply" | "restore" | "error" | "poll" | "info";
  title: string;
  detail: string;
}

// ---------- main → renderer 事件 ----------

export interface ApplyResultEvent {
  region: "base" | "group";
  profileId?: number;
  profileName?: string;
  result: ApplyResultKind;
  detail: string;
}

export interface ClientEvents {
  snapshot: DaemonSnapshot;
  login_state: LoginState;
  daemon_status: DaemonProcStatus;
  wsl_status: WslStatus;
  timeline: TimelineEvent;
  focus_tab: { tab: "home" | "config" | "settings" };
  apply_result: ApplyResultEvent;
  config_available: Record<string, never>;
  auth_invalid: { message: string };
  binding_removed: { profileId: number; name: string };
}

export type ClientEventName = keyof ClientEvents;

// ---------- IPC 频道 ----------

export const IPC2 = {
  GET_BOOTSTRAP: "leycode2:getBootstrap",
  RETRY_WSL: "leycode2:retryWsl",
  DAEMON_CMD: "leycode2:daemonCmd",
  LOGIN_START: "leycode2:loginStart",
  LOGIN_CHOOSE_GROUP: "leycode2:loginChooseGroup",
  LOGIN_CANCEL: "leycode2:loginCancel",
  SETTINGS_GET: "leycode2:settingsGet",
  SETTINGS_SET: "leycode2:settingsSet",
  PICK_FOLDER: "leycode2:pickFolder",
  OPEN_LOGS: "leycode2:openLogs",
  COPY_TEXT: "leycode2:copyText",
  GET_TIMELINE: "leycode2:getTimeline",
  LOG_FROM_RENDERER: "leycode2:logFromRenderer",
  EVENT: "leycode2:event",
} as const;

export interface PickedFolder {
  winPath: string;
  wslPath: string;
}

// ---------- window.leycode ----------

export interface LeycodeApi {
  getBootstrap(): Promise<Bootstrap>;
  retryWsl(): Promise<Bootstrap>;
  daemon: {
    status(): Promise<DaemonSnapshot>;
    listProfiles(): Promise<{ profiles: DeviceProfileOption[] }>;
    listGroups(): Promise<{ groups: DeviceGroupOption[] }>;
    setGroup(groupId: number): Promise<DaemonSnapshot>;
    enableBinding(profileId: number): Promise<EnableBindingResult>;
    commitBindingPaths(profileId: number, projectPaths: Record<string, string[]>): Promise<DaemonSnapshot>;
    cancelBinding(profileId: number): Promise<DaemonSnapshot>;
    disableBinding(profileId: number): Promise<DaemonSnapshot>;
    setProjectPaths(profileId: number, slug: string, paths: string[]): Promise<DaemonSnapshot>;
    setSync(enabled: boolean): Promise<DaemonSnapshot>;
    applyNow(profileId?: number): Promise<DaemonSnapshot>;
    confirmInitialApply(): Promise<DaemonSnapshot>;
    logout(): Promise<DaemonSnapshot>;
  };
  login: {
    start(): Promise<void>;
    chooseGroup(groupId: number): Promise<void>;
    cancel(): Promise<void>;
  };
  settings: {
    get(): Promise<LocalSettings>;
    set(patch: Partial<LocalSettings>): Promise<LocalSettings>;
  };
  system: {
    pickFolder(): Promise<PickedFolder | null>;
    openLogsDir(which: "main" | "daemon"): Promise<void>;
    copyText(text: string): Promise<void>;
    getTimeline(): Promise<TimelineEvent[]>;
    reportError(message: string, stack?: string): void;
  };
  on<K extends ClientEventName>(name: K, cb: (payload: ClientEvents[K]) => void): () => void;
}

declare global {
  interface Window {
    leycode?: LeycodeApi;
  }
}
```

- [ ] **Step 3: typecheck**

Run: `npm run typecheck`
Expected: PASS（新文件无人引用也须编译通过；mock 的旧 types.ts 不受影响）

- [ ] **Step 4: Commit**

```bash
git add package.json src/shared/contract.ts
git commit -m "feat(shell): 工程更名 leycode-client + IPC/快照契约 contract.ts（对齐 daemon 附录 A）"
```
