# Leycode Electron 壳 Plan · Part 4/6 — Task S7（启动序列+门控）

> 本文件是该实现计划的一部分。全局约束、契约附录与任务索引见 [00-overview.md](00-overview.md)——执行任何任务前先读它。任务按编号顺序执行。

### Task S7: main 启动序列重写 + renderer 门控流（mock 主干替换的枢轴任务）

**Files:**
- Modify(重写): `src/main/index.ts`、`src/main/ipc.ts`、`src/preload/index.ts`
- Create: `src/renderer/src/store/app-store.tsx`、`src/renderer/src/store/derive.ts`、`src/renderer/src/pages/gate.tsx`
- Modify(重写): `src/renderer/src/App.tsx`；`src/renderer/src/pages/home.tsx`、`src/renderer/src/pages/settings.tsx` 先替换为占位卡（S9/S11 重写整文件）
- Delete: `src/main/state.ts`、`src/main/tray.ts`（S8 重建）、`src/main/notify.ts`（S8 重建）、`src/shared/types.ts`、`src/shared/seed.ts`、`src/shared/selectors.ts`、`src/renderer/src/data/`（整目录）、`src/renderer/src/store/client-store.tsx`、`src/renderer/src/pages/config-define.tsx`、`src/renderer/src/components/stat-card.tsx`
- Test: `src/renderer/src/store/derive.test.ts`

**Interfaces:**
- Consumes: S2 contract、S3 log/settings、S4 wsl、S5 DaemonClient、S6 LoginFlow。
- Produces:
  - main 侧 `Ctx`（index.ts 内部）：`{ log, settings, win, wsl, daemon, snapshot, loginFlow, quitting, reboot(), send(name, payload), getTimeline(), onDaemonEvent 挂钩 }`——S8 只增挂钩，不改结构
  - renderer `useApp(): { api: LeycodeApi; boot; snapshot; login; phase: AppPhase; refreshBootstrap() }`
  - `derive.derivePhase(hasBridge, boot, snapshot, login): AppPhase`；`AppPhase = "no-bridge"|"booting"|"wsl-missing"|"daemon-down"|"login"|"login-flow"|"select-group"|"registering"|"main"`
- 交付判据：`npm run dev` 在 macOS 上启动 → 门控页显示「当前系统不是 Windows（开发模式）」的 WSL 引导页且不 crash；typecheck / vitest 全绿。

- [ ] **Step 1: 写 derive.ts 失败测试**

`src/renderer/src/store/derive.test.ts`：

```ts
import { describe, expect, it } from "vitest";
import type { Bootstrap, DaemonSnapshot, LoginState } from "@shared/contract";
import { derivePhase } from "./derive";

const idle: LoginState = { phase: "idle" };
const boot = (over: Partial<Bootstrap> = {}): Bootstrap => ({
  appVersion: "0.2.0",
  settings: { hubUrl: "http://x", autoLaunch: false, closeBehavior: "minimize", notifyLevel: "all" },
  wsl: { ok: true, distro: "Ubuntu", home: "/home/u", error: "" },
  daemon: { running: true, restarting: false, failures: 0, daemonVersion: "0.2.0" },
  snapshot: null,
  ...over,
});
const snap = (loggedIn: boolean) => ({ loggedIn } as unknown as DaemonSnapshot);

describe("derivePhase", () => {
  it("无 bridge → no-bridge", () => {
    expect(derivePhase(false, null, null, idle)).toBe("no-bridge");
  });
  it("bootstrap 未回 / wsl 探测中 → booting", () => {
    expect(derivePhase(true, null, null, idle)).toBe("booting");
    expect(derivePhase(true, boot({ wsl: null }), null, idle)).toBe("booting");
  });
  it("wsl 失败 → wsl-missing", () => {
    expect(derivePhase(true, boot({ wsl: { ok: false, distro: "", home: "", error: "x" } }), null, idle)).toBe("wsl-missing");
  });
  it("daemon 连续失败 → daemon-down", () => {
    expect(
      derivePhase(true, boot({ daemon: { running: false, restarting: false, failures: 5, daemonVersion: "" } }), null, idle),
    ).toBe("daemon-down");
  });
  it("登录流程各阶段", () => {
    expect(derivePhase(true, boot(), snap(false), { phase: "waiting_browser" })).toBe("login-flow");
    expect(derivePhase(true, boot(), snap(false), { phase: "select_group", groups: [] })).toBe("select-group");
    expect(derivePhase(true, boot(), snap(false), { phase: "registering" })).toBe("registering");
  });
  it("未登录 → login；已登录 → main", () => {
    expect(derivePhase(true, boot(), snap(false), idle)).toBe("login");
    expect(derivePhase(true, boot(), snap(true), idle)).toBe("main");
  });
});
```

Run: `npx vitest run src/renderer/src/store/derive.test.ts` → FAIL

- [ ] **Step 2: 实现 derive.ts**

```ts
import type { Bootstrap, DaemonSnapshot, LoginState } from "@shared/contract";

export type AppPhase =
  | "no-bridge"
  | "booting"
  | "wsl-missing"
  | "daemon-down"
  | "login"
  | "login-flow"
  | "select-group"
  | "registering"
  | "main";

export function derivePhase(
  hasBridge: boolean,
  boot: Bootstrap | null,
  snapshot: DaemonSnapshot | null,
  login: LoginState,
): AppPhase {
  if (!hasBridge) return "no-bridge";
  if (!boot || !boot.wsl) return "booting";
  if (!boot.wsl.ok) return "wsl-missing";
  if (login.phase === "select_group") return "select-group";
  if (login.phase === "registering") return "registering";
  if (login.phase === "waiting_browser") return "login-flow";
  if (!boot.daemon.running && boot.daemon.failures >= 5) return "daemon-down";
  const snap = snapshot ?? boot.snapshot;
  if (!snap) return "booting";
  return snap.loggedIn ? "main" : "login";
}
```

Run: `npx vitest run src/renderer/src/store/derive.test.ts` → PASS

- [ ] **Step 3: 重写 src/main/index.ts**

```ts
import { app, BrowserWindow, shell } from "electron";
import { hostname } from "node:os";
import path from "node:path";
import { join } from "node:path";
import type { Bootstrap, ClientEventName, ClientEvents, DaemonSnapshot, TimelineEvent, WslStatus } from "@shared/contract";
import { LoginFlow } from "./auth";
import { DaemonClient } from "./daemon";
import { createLogger, type Logger } from "./log";
import { SettingsStore } from "./settings";
import { daemonSpawnArgs, deployDaemon, detectWsl, runWsl } from "./wsl";
import { registerIpc } from "./ipc";

export interface Ctx {
  log: Logger;
  settings: SettingsStore;
  win: BrowserWindow | null;
  wsl: WslStatus | null;
  daemon: DaemonClient | null;
  snapshot: DaemonSnapshot | null;
  loginFlow: LoginFlow | null;
  quitting: boolean;
  send<K extends ClientEventName>(name: K, payload: ClientEvents[K]): void;
  reboot(): Promise<void>;
  bootstrapOf(): Bootstrap;
  startLogin(): Promise<void>;
  getTimeline(): TimelineEvent[];
  /** S8 挂钩：daemon 事件旁路（tray/notify/timeline）。S7 阶段为空实现。 */
  onDaemonEvent(name: string, payload: Record<string, unknown>): void;
}

let ctx: Ctx;

function createWindow(c: Ctx): BrowserWindow {
  const win = new BrowserWindow({
    width: 960,
    height: 640,
    minWidth: 720,
    minHeight: 480,
    show: false,
    autoHideMenuBar: true,
    title: "Leycode 客户端",
    icon: path.join(__dirname, "../../resources/icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.mjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.on("ready-to-show", () => win.show());
  win.on("close", (e) => {
    if (!c.quitting && c.settings.get().closeBehavior === "minimize") {
      e.preventDefault();
      win.hide();
    }
  });
  win.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url);
    return { action: "deny" };
  });
  if (process.env["ELECTRON_RENDERER_URL"]) {
    win.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    win.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
  return win;
}

async function boot(c: Ctx): Promise<void> {
  c.wsl = null;
  const wsl = await detectWsl(c.log);
  c.wsl = wsl;
  c.send("wsl_status", wsl);
  if (!wsl.ok) {
    c.log.warn("WSL 不可用，停在引导页", { error: wsl.error });
    return;
  }
  try {
    await deployDaemon(app.getVersion(), wsl.home, c.log);
  } catch (err) {
    c.wsl = { ...wsl, ok: false, error: `daemon 部署失败：${err instanceof Error ? err.message : String(err)}` };
    c.send("wsl_status", c.wsl);
    return;
  }
  if (c.daemon) return; // 重试路径下已在运行
  const client = new DaemonClient({
    command: "wsl.exe",
    args: daemonSpawnArgs(wsl.home),
    log: c.log,
    onEvent: (name, payload) => {
      if (name === "state_changed" && payload.snapshot) {
        c.snapshot = payload.snapshot as DaemonSnapshot;
        c.send("snapshot", c.snapshot);
      } else {
        // 契约内事件透传 renderer；未知事件仅日志
        const known: ClientEventName[] = ["config_available", "apply_result", "auth_invalid", "binding_removed"];
        if ((known as string[]).includes(name)) {
          c.send(name as ClientEventName, payload as never);
        } else {
          c.log.debug("daemon 事件（未透传）", { name });
        }
      }
      c.onDaemonEvent(name, payload);
    },
    onStatus: (s) => c.send("daemon_status", s),
    // 探针实测：kill wsl.exe 不传导到 WSL 内进程——拉起前先清孤儿（daemon 侧另有 flock 双保险）
    beforeSpawn: async () => {
      await runWsl(["--exec", "pkill", "-f", ".leycode/bin/leycode-daemon"], c.log);
    },
    forceKill: async () => {
      await runWsl(["--exec", "pkill", "-f", ".leycode/bin/leycode-daemon"], c.log);
    },
  });
  c.daemon = client;
  client.start();
  try {
    c.snapshot = await client.request<DaemonSnapshot>("status");
    c.send("snapshot", c.snapshot);
  } catch (err) {
    c.log.warn("首个 status 查询失败（daemon 可能仍在启动）", { err: String(err) });
  }
}

async function startLogin(c: Ctx): Promise<void> {
  if (!c.wsl?.ok) throw new Error("WSL 未就绪，无法登录");
  if (!c.daemon) throw new Error("daemon 未运行");
  if (c.loginFlow) throw new Error("已有登录流程进行中");
  const flow = new LoginFlow({
    hubUrl: c.settings.get().hubUrl,
    hostname: hostname(),
    wslDistro: c.wsl.distro,
    log: c.log,
    openBrowser: (url) => void shell.openExternal(url),
    onPhase: (s) => c.send("login_state", s),
  });
  c.loginFlow = flow;
  try {
    const out = await flow.run();
    const snap = await c.daemon.request<DaemonSnapshot>("adopt_device", {
      serverUrl: out.serverUrl,
      deviceId: out.deviceId,
      deviceToken: out.deviceToken,
      syncEnabled: out.syncEnabled,
      group: out.group,
      account: out.account,
    });
    c.snapshot = snap;
    c.send("snapshot", snap);
    c.log.info("登录完成", { deviceId: out.deviceId });
  } finally {
    c.loginFlow = null; // RegisterOutcome（含 deviceToken）随作用域消亡
  }
}

app.whenReady().then(() => {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  const log = createLogger(join(app.getPath("userData"), "logs"), { mirrorConsole: !app.isPackaged });
  log.info("应用启动", { version: app.getVersion(), packaged: app.isPackaged, platform: process.platform });
  const settings = new SettingsStore(join(app.getPath("userData"), "settings.json"));

  ctx = {
    log,
    settings,
    win: null,
    wsl: null,
    daemon: null,
    snapshot: null,
    loginFlow: null,
    quitting: false,
    send: (name, payload) => ctx.win?.webContents.send("leycode2:event", { name, payload }),
    reboot: () => boot(ctx),
    bootstrapOf: () => ({
      appVersion: app.getVersion(),
      settings: settings.get(),
      wsl: ctx.wsl,
      daemon: ctx.daemon?.status() ?? { running: false, restarting: false, failures: 0, daemonVersion: "" },
      snapshot: ctx.snapshot,
    }),
    startLogin: () => startLogin(ctx),
    getTimeline: () => [], // S8 接管
    onDaemonEvent: () => {}, // S8 接管
  };

  app.on("second-instance", () => {
    if (ctx.win) {
      if (ctx.win.isMinimized()) ctx.win.restore();
      ctx.win.show();
      ctx.win.focus();
    }
  });

  registerIpc(ctx);
  ctx.win = createWindow(ctx);
  void boot(ctx);
});

app.on("before-quit", (e) => {
  if (!ctx || ctx.quitting) return;
  e.preventDefault();
  ctx.quitting = true;
  ctx.log.info("应用退出，停止 daemon");
  Promise.resolve(ctx.daemon?.stop()).finally(() => app.quit());
});

app.on("window-all-closed", () => {
  if (ctx?.settings.get().closeBehavior === "quit") app.quit();
});
```

- [ ] **Step 4: 重写 src/main/ipc.ts**

```ts
import { clipboard, dialog, ipcMain, shell, app } from "electron";
import { join } from "node:path";
import { IPC2, type LocalSettings, type PickedFolder } from "@shared/contract";
import type { Ctx } from "./index";
import { winToWslPath } from "./wsl";

const DAEMON_CMDS = new Set([
  "status", "list_groups", "list_profiles", "set_group",
  "enable_binding", "commit_binding_paths", "cancel_binding", "disable_binding",
  "set_project_paths", "set_sync", "apply_now", "confirm_initial_apply", "logout",
]);

export function registerIpc(ctx: Ctx): void {
  ipcMain.handle(IPC2.GET_BOOTSTRAP, () => ctx.bootstrapOf());

  ipcMain.handle(IPC2.RETRY_WSL, async () => {
    await ctx.reboot();
    return ctx.bootstrapOf();
  });

  ipcMain.handle(IPC2.DAEMON_CMD, (_e, cmd: string, args: Record<string, unknown> = {}) => {
    if (!DAEMON_CMDS.has(cmd)) throw new Error(`未知 daemon 命令: ${cmd}`);
    if (!ctx.daemon) throw new Error("daemon 未运行");
    return ctx.daemon.request(cmd, args);
  });

  ipcMain.handle(IPC2.LOGIN_START, () => ctx.startLogin());
  ipcMain.handle(IPC2.LOGIN_CHOOSE_GROUP, (_e, groupId: number) => ctx.loginFlow?.chooseGroup(groupId));
  ipcMain.handle(IPC2.LOGIN_CANCEL, () => ctx.loginFlow?.cancel());

  ipcMain.handle(IPC2.SETTINGS_GET, () => ctx.settings.get());
  ipcMain.handle(IPC2.SETTINGS_SET, (_e, patch: Partial<LocalSettings>) => {
    const next = ctx.settings.set(patch);
    if (patch.autoLaunch !== undefined) {
      app.setLoginItemSettings({ openAtLogin: next.autoLaunch });
      ctx.log.info("开机自启已更新", { autoLaunch: next.autoLaunch });
    }
    return next;
  });

  ipcMain.handle(IPC2.PICK_FOLDER, async (): Promise<PickedFolder | null> => {
    if (!ctx.win) return null;
    const res = await dialog.showOpenDialog(ctx.win, {
      title: "选择项目文件夹（WSL 内或 Windows 盘符路径均可）",
      properties: ["openDirectory"],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const winPath = res.filePaths[0];
    const wslPath = await winToWslPath(winPath, ctx.log);
    return { winPath, wslPath };
  });

  ipcMain.handle(IPC2.OPEN_LOGS, async (_e, which: "main" | "daemon") => {
    if (which === "main") {
      await shell.openPath(join(app.getPath("userData"), "logs"));
      return;
    }
    if (!ctx.wsl?.ok) throw new Error("WSL 未就绪");
    // /home/u → \\wsl$\<distro>\home\u\.leycode\logs
    const unc = `\\\\wsl$\\${ctx.wsl.distro}${ctx.wsl.home.replaceAll("/", "\\")}\\.leycode\\logs`;
    ctx.log.info("打开 daemon 日志目录", { unc });
    await shell.openPath(unc);
  });

  ipcMain.handle(IPC2.COPY_TEXT, (_e, text: string) => clipboard.writeText(text));
  ipcMain.handle(IPC2.GET_TIMELINE, () => ctx.getTimeline());
  ipcMain.on(IPC2.LOG_FROM_RENDERER, (_e, message: string, stack?: string) => {
    ctx.log.child("renderer").error(message, { stack: stack?.slice(0, 2000) });
  });
}
```

- [ ] **Step 5: 重写 src/preload/index.ts**

```ts
import { contextBridge, ipcRenderer } from "electron";
import { IPC2, type ClientEventName, type ClientEvents, type LeycodeApi } from "@shared/contract";

const daemonCmd = <T>(cmd: string, args: Record<string, unknown> = {}) =>
  ipcRenderer.invoke(IPC2.DAEMON_CMD, cmd, args) as Promise<T>;

const api: LeycodeApi = {
  getBootstrap: () => ipcRenderer.invoke(IPC2.GET_BOOTSTRAP),
  retryWsl: () => ipcRenderer.invoke(IPC2.RETRY_WSL),
  daemon: {
    status: () => daemonCmd("status"),
    listProfiles: () => daemonCmd("list_profiles"),
    listGroups: () => daemonCmd("list_groups"),
    setGroup: (groupId) => daemonCmd("set_group", { groupId }),
    enableBinding: (profileId) => daemonCmd("enable_binding", { profileId }),
    commitBindingPaths: (profileId, projectPaths) => daemonCmd("commit_binding_paths", { profileId, projectPaths }),
    cancelBinding: (profileId) => daemonCmd("cancel_binding", { profileId }),
    disableBinding: (profileId) => daemonCmd("disable_binding", { profileId }),
    setProjectPaths: (profileId, slug, paths) => daemonCmd("set_project_paths", { profileId, slug, paths }),
    setSync: (enabled) => daemonCmd("set_sync", { enabled }),
    applyNow: (profileId) => daemonCmd("apply_now", profileId === undefined ? {} : { profileId }),
    confirmInitialApply: () => daemonCmd("confirm_initial_apply"),
    logout: () => daemonCmd("logout"),
  },
  login: {
    start: () => ipcRenderer.invoke(IPC2.LOGIN_START),
    chooseGroup: (groupId) => ipcRenderer.invoke(IPC2.LOGIN_CHOOSE_GROUP, groupId),
    cancel: () => ipcRenderer.invoke(IPC2.LOGIN_CANCEL),
  },
  settings: {
    get: () => ipcRenderer.invoke(IPC2.SETTINGS_GET),
    set: (patch) => ipcRenderer.invoke(IPC2.SETTINGS_SET, patch),
  },
  system: {
    pickFolder: () => ipcRenderer.invoke(IPC2.PICK_FOLDER),
    openLogsDir: (which) => ipcRenderer.invoke(IPC2.OPEN_LOGS, which),
    copyText: (text) => ipcRenderer.invoke(IPC2.COPY_TEXT, text),
    getTimeline: () => ipcRenderer.invoke(IPC2.GET_TIMELINE),
    reportError: (message, stack) => ipcRenderer.send(IPC2.LOG_FROM_RENDERER, message, stack),
  },
  on: <K extends ClientEventName>(name: K, cb: (payload: ClientEvents[K]) => void) => {
    const handler = (_e: unknown, msg: { name: ClientEventName; payload: unknown }) => {
      if (msg.name === name) cb(msg.payload as ClientEvents[K]);
    };
    ipcRenderer.on(IPC2.EVENT, handler);
    return () => ipcRenderer.removeListener(IPC2.EVENT, handler);
  },
};

contextBridge.exposeInMainWorld("leycode", api);
```

- [ ] **Step 6: 写 renderer store 与门控页**

`src/renderer/src/store/app-store.tsx`：

```tsx
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Bootstrap, DaemonSnapshot, LeycodeApi, LoginState, TimelineEvent } from "@shared/contract";
import { derivePhase, type AppPhase } from "./derive";

interface AppStore {
  api: LeycodeApi | null;
  boot: Bootstrap | null;
  snapshot: DaemonSnapshot | null;
  login: LoginState;
  timeline: TimelineEvent[];
  phase: AppPhase;
  refreshBootstrap(): Promise<void>;
}

const AppCtx = createContext<AppStore | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const api = useMemo(() => window.leycode ?? null, []);
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [snapshot, setSnapshot] = useState<DaemonSnapshot | null>(null);
  const [login, setLogin] = useState<LoginState>({ phase: "idle" });
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);

  const refreshBootstrap = useCallback(async () => {
    if (!api) return;
    const b = await api.getBootstrap();
    setBoot(b);
    if (b.snapshot) setSnapshot(b.snapshot);
  }, [api]);

  useEffect(() => {
    if (!api) return;
    void refreshBootstrap();
    void api.system.getTimeline().then(setTimeline);
    const subs = [
      api.on("snapshot", (s) => {
        setSnapshot(s);
        setLogin((l) => (s.loggedIn && l.phase !== "idle" ? { phase: "idle" } : l));
      }),
      api.on("login_state", setLogin),
      api.on("wsl_status", () => void refreshBootstrap()),
      api.on("daemon_status", () => void refreshBootstrap()),
      api.on("timeline", (ev) => setTimeline((t) => [ev, ...t].slice(0, 50))),
    ];
    const onError = (e: ErrorEvent) => api.system.reportError(e.message, e.error?.stack);
    window.addEventListener("error", onError);
    return () => {
      subs.forEach((u) => u());
      window.removeEventListener("error", onError);
    };
  }, [api, refreshBootstrap]);

  const phase = derivePhase(api !== null, boot, snapshot, login);
  const value = useMemo(
    () => ({ api, boot, snapshot, login, timeline, phase, refreshBootstrap }),
    [api, boot, snapshot, login, timeline, phase, refreshBootstrap],
  );
  return <AppCtx.Provider value={value}>{children}</AppCtx.Provider>;
}

export function useApp(): AppStore {
  const v = useContext(AppCtx);
  if (!v) throw new Error("useApp 须在 AppProvider 内使用");
  return v;
}

/** 统一动作封装：错误 → toast。 */
export function useAction() {
  return useCallback(async <T,>(fn: () => Promise<T>, onError: (msg: string) => void): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, []);
}
```

`src/renderer/src/pages/gate.tsx`（用现有 `components/ui` 的 Card/Button/Input/Label；此处为完整文件）：

```tsx
import { useState } from "react";
import { Loader2, MonitorX, RefreshCw, TriangleAlert } from "lucide-react";
import type { DeviceGroupOption, WslStatus } from "@shared/contract";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-screen items-center justify-center bg-background p-8">{children}</div>;
}

export function BootingGate() {
  return (
    <Shell>
      <div className="flex items-center gap-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> 正在初始化…
      </div>
    </Shell>
  );
}

export function NoBridgeGate() {
  return (
    <Shell>
      <Card className="max-w-md">
        <CardHeader><CardTitle>非 Electron 环境</CardTitle></CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          window.leycode 不可用——请通过 Leycode 客户端启动本界面（浏览器直开仅用于样式调试）。
        </CardContent>
      </Card>
    </Shell>
  );
}

export function WslMissingGate({ status, onRetry, onOpenLogs }: { status: WslStatus; onRetry: () => void; onOpenLogs: () => void }) {
  return (
    <Shell>
      <Card className="max-w-lg">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><MonitorX className="h-5 w-5" /> 未检测到可用的 WSL</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          <p className="text-destructive">{status.error}</p>
          <p className="text-muted-foreground">
            Leycode 客户端需要 Windows + WSL2（Claude Code 运行在 WSL 中）。请在管理员 PowerShell 执行
            <code className="mx-1 rounded bg-muted px-1">wsl --install</code> 并重启后重试。
          </p>
          <div className="flex gap-2">
            <Button onClick={onRetry}><RefreshCw className="mr-1 h-4 w-4" /> 重新检测</Button>
            <Button variant="outline" onClick={onOpenLogs}>打开日志目录</Button>
          </div>
        </CardContent>
      </Card>
    </Shell>
  );
}

export function DaemonDownGate({ onOpenLogs }: { onOpenLogs: () => void }) {
  return (
    <Shell>
      <Card className="max-w-lg">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-destructive">
            <TriangleAlert className="h-5 w-5" /> 后台进程（daemon）无法启动
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm text-muted-foreground">
          <p>连续多次拉起失败。请查看 WSL 侧日志（~/.leycode/logs/）后反馈。</p>
          <Button variant="outline" onClick={onOpenLogs}>打开 daemon 日志目录</Button>
        </CardContent>
      </Card>
    </Shell>
  );
}

export function LoginGate({
  hubUrl, error, busy, onChangeHubUrl, onLogin,
}: { hubUrl: string; error: string; busy: boolean; onChangeHubUrl: (v: string) => void; onLogin: () => void }) {
  const [editing, setEditing] = useState(false);
  return (
    <Shell>
      <Card className="w-[420px]">
        <CardHeader><CardTitle>Leycode 设备接入</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">登录后可选择归属组并同步 Claude Code 配置。</p>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <Button className="w-full" disabled={busy} onClick={onLogin}>
            {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null} 使用浏览器登录
          </Button>
          <div className="space-y-1">
            <button className="text-xs text-muted-foreground underline" onClick={() => setEditing((v) => !v)}>
              中台地址：{hubUrl}
            </button>
            {editing && (
              <div className="space-y-1">
                <Label htmlFor="hub">中台地址</Label>
                <Input id="hub" value={hubUrl} onChange={(e) => onChangeHubUrl(e.target.value)} placeholder="https://leycode.example.com" />
              </div>
            )}
          </div>
        </CardContent>
      </Card>
    </Shell>
  );
}

export function WaitingBrowserGate({ onCancel }: { onCancel: () => void }) {
  return (
    <Shell>
      <Card className="w-[420px]">
        <CardContent className="space-y-4 pt-6 text-center">
          <Loader2 className="mx-auto h-6 w-6 animate-spin text-muted-foreground" />
          <p className="text-sm">已打开系统浏览器，请在浏览器中完成登录与授权…</p>
          <Button variant="outline" onClick={onCancel}>取消</Button>
        </CardContent>
      </Card>
    </Shell>
  );
}

export function SelectGroupGate({
  groups, onChoose, onCancel,
}: { groups: DeviceGroupOption[]; onChoose: (id: number) => void; onCancel: () => void }) {
  const [picked, setPicked] = useState<number | null>(null);
  return (
    <Shell>
      <Card className="w-[460px]">
        <CardHeader><CardTitle>选择本机的归属组</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            {groups.map((g) => (
              <label key={g.id} className="flex cursor-pointer items-center gap-3 rounded-md border p-3 hover:bg-muted">
                <input type="radio" name="group" checked={picked === g.id} onChange={() => setPicked(g.id)} />
                <span className="flex-1">
                  <span className="font-medium">{g.name}</span>
                  <span className="ml-2 text-xs text-muted-foreground">{g.slug}{g.role ? ` · 你的角色: ${g.role}` : ""}</span>
                </span>
              </label>
            ))}
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onCancel}>取消</Button>
            <Button disabled={picked === null} onClick={() => picked !== null && onChoose(picked)}>确定</Button>
          </div>
        </CardContent>
      </Card>
    </Shell>
  );
}

export function RegisteringGate() {
  return (
    <Shell>
      <div className="flex items-center gap-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> 正在登记设备…
      </div>
    </Shell>
  );
}
```

- [ ] **Step 7: 重写 App.tsx 与页面占位**

`src/renderer/src/App.tsx`：

```tsx
import { useEffect, useState } from "react";
import { AppProvider, useApp } from "@/store/app-store";
import { ToastProvider } from "@/components/toast"; // 沿 mock 现有 toast 组件的导出形态
import {
  BootingGate, DaemonDownGate, LoginGate, NoBridgeGate,
  RegisteringGate, SelectGroupGate, WaitingBrowserGate, WslMissingGate,
} from "@/pages/gate";
import HomePage from "@/pages/home";
import ConfigPage from "@/pages/config";
import SettingsPage from "@/pages/settings";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

type Tab = "home" | "config" | "settings";

function MainShell() {
  const [tab, setTab] = useState<Tab>("home");
  const { api } = useApp();
  // 通知点击跳 tab
  useEffect(() => api?.on("focus_tab", ({ tab: t }) => setTab(t)), [api]);
  return (
    <div className="min-h-screen bg-background">
      <header className="flex items-center justify-between border-b px-6 py-3">
        <div className="font-semibold">Leycode 客户端</div>
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
          <TabsList>
            <TabsTrigger value="home">首页</TabsTrigger>
            <TabsTrigger value="config">配置</TabsTrigger>
            <TabsTrigger value="settings">设置</TabsTrigger>
          </TabsList>
        </Tabs>
      </header>
      <main className="p-6">
        {tab === "home" && <HomePage />}
        {tab === "config" && <ConfigPage />}
        {tab === "settings" && <SettingsPage />}
      </main>
    </div>
  );
}

function Gate() {
  const { api, boot, login, phase, refreshBootstrap } = useApp();
  const [loginError, setLoginError] = useState("");
  const [busy, setBusy] = useState(false);

  switch (phase) {
    case "no-bridge":
      return <NoBridgeGate />;
    case "booting":
      return <BootingGate />;
    case "wsl-missing":
      return (
        <WslMissingGate
          status={boot!.wsl!}
          onRetry={() => void api!.retryWsl().then(() => refreshBootstrap())}
          onOpenLogs={() => void api!.system.openLogsDir("main")}
        />
      );
    case "daemon-down":
      return <DaemonDownGate onOpenLogs={() => void api!.system.openLogsDir("daemon")} />;
    case "login":
      return (
        <LoginGate
          hubUrl={boot!.settings.hubUrl}
          error={loginError || (login.phase === "error" ? login.error ?? "" : "")}
          busy={busy}
          onChangeHubUrl={(v) => void api!.settings.set({ hubUrl: v }).then(() => refreshBootstrap())}
          onLogin={() => {
            setBusy(true);
            setLoginError("");
            api!.login.start()
              .catch((e: Error) => setLoginError(e.message))
              .finally(() => setBusy(false));
          }}
        />
      );
    case "login-flow":
      return <WaitingBrowserGate onCancel={() => void api!.login.cancel()} />;
    case "select-group":
      return (
        <SelectGroupGate
          groups={login.groups ?? []}
          onChoose={(id) => void api!.login.chooseGroup(id)}
          onCancel={() => void api!.login.cancel()}
        />
      );
    case "registering":
      return <RegisteringGate />;
    case "main":
      return <MainShell />;
  }
}

export default function App() {
  return (
    <ToastProvider>
      <AppProvider>
        <Gate />
      </AppProvider>
    </ToastProvider>
  );
}
```

> 说明：mock 的 `components/toast.tsx` 若导出形态不同（如 `Toaster` + `useToast`），按现有导出适配 import——组件本体沿用不重写。

`src/renderer/src/pages/home.tsx` 占位（S9 重写整文件）：

```tsx
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useApp } from "@/store/app-store";

export default function HomePage() {
  const { snapshot } = useApp();
  return (
    <Card>
      <CardHeader><CardTitle>状态</CardTitle></CardHeader>
      <CardContent className="text-sm text-muted-foreground">
        已登录：{snapshot?.account?.displayName ?? "-"} @ {snapshot?.group?.name ?? "-"}（首页正式版见 Task S9）
      </CardContent>
    </Card>
  );
}
```

`src/renderer/src/pages/config.tsx` 占位（S10 重写整文件）：

```tsx
import { Card, CardContent } from "@/components/ui/card";

export default function ConfigPage() {
  return <Card><CardContent className="pt-6 text-sm text-muted-foreground">配置页见 Task S10</CardContent></Card>;
}
```

`src/renderer/src/pages/settings.tsx` 占位（S11 重写整文件）：

```tsx
import { Card, CardContent } from "@/components/ui/card";

export default function SettingsPage() {
  return <Card><CardContent className="pt-6 text-sm text-muted-foreground">设置页见 Task S11</CardContent></Card>;
}
```

- [ ] **Step 8: 删除 mock 残留**

```bash
git rm src/main/state.ts src/main/tray.ts src/main/notify.ts \
  src/shared/types.ts src/shared/seed.ts src/shared/selectors.ts \
  src/renderer/src/store/client-store.tsx src/renderer/src/pages/config-define.tsx \
  src/renderer/src/components/stat-card.tsx
git rm -r src/renderer/src/data
```

随后全局搜索残余引用并清理：`grep -rn "client-store\|@shared/types\|@shared/seed\|@shared/selectors\|config-define\|stat-card" src/ | grep -v node_modules`——期望无输出（`main.tsx` 若引用旧 store 需同步改为直接渲染 `<App />`）。

- [ ] **Step 9: typecheck + 全测 + macOS dev 冒烟**

Run: `npm run typecheck && npm test`
Expected: PASS（旧 mock 测试已随文件删除；derive/log/settings/wsl-parse/daemon/pkce/auth 测试全绿）

Run: `npm run dev`
Expected: 窗口打开 → 显示「未检测到可用的 WSL」引导页（macOS 预期行为），无白屏、无未捕获异常；`~/Library/Application Support/leycode-client/logs/` 出现 main 日志。Ctrl+C 结束。

- [ ] **Step 10: Commit**

```bash
git add -A
git commit -m "feat(shell): main 启动序列/IPC/preload 重写 + renderer 门控流（WSL 检测→部署→daemon→登录→登记），移除 mock 数据层"
```
