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
