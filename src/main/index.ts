import { app, BrowserWindow, shell } from "electron";
import { hostname } from "node:os";
import path from "node:path";
import { join } from "node:path";
import type { Bootstrap, ClaudeCliStatus, ClientEventName, ClientEvents, DaemonSnapshot, TimelineEvent, WslStatus } from "@shared/contract";
import { LoginFlow } from "./auth";
import { ClaudeInstaller, detectClaudeCli } from "./claude-cli";
import { DaemonClient } from "./daemon";
import { createLogger, type Logger } from "./log";
import { SettingsStore } from "./settings";
import { daemonSpawnArgs, deployDaemon, detectWsl, runWsl } from "./wsl";
import { registerIpc } from "./ipc";
import { Timeline } from "./timeline";
import { createTray } from "./tray";
import { sendNotification } from "./notify";

export interface Ctx {
  log: Logger;
  settings: SettingsStore;
  win: BrowserWindow | null;
  wsl: WslStatus | null;
  daemon: DaemonClient | null;
  snapshot: DaemonSnapshot | null;
  loginFlow: LoginFlow | null;
  claudeCli: ClaudeCliStatus | null;
  claudeInstaller: ClaudeInstaller | null;
  refreshClaudeCli(): Promise<ClaudeCliStatus>;
  pushTimeline(kind: TimelineEvent["kind"], title: string, detail: string): void;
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
let trayHandle: ReturnType<typeof createTray> | null = null;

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
  // Claude CLI 检测不阻塞 daemon 链路（非阻断策略，设计 §一）
  void c.refreshClaudeCli();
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
    claudeCli: null,
    claudeInstaller: null,
    refreshClaudeCli: async () => {
      ctx.claudeCli = { checking: true, installed: false, version: "", path: "", error: "" };
      ctx.send("claude_cli_status", ctx.claudeCli);
      const st = await detectClaudeCli(ctx.log);
      ctx.claudeCli = st;
      ctx.send("claude_cli_status", st);
      return st;
    },
    pushTimeline: () => {}, // timeline 创建后接管（同 getTimeline 模式）
    quitting: false,
    send: (name, payload) => ctx.win?.webContents.send("leycode2:event", { name, payload }),
    reboot: () => boot(ctx),
    bootstrapOf: () => ({
      appVersion: app.getVersion(),
      settings: settings.get(),
      wsl: ctx.wsl,
      daemon: ctx.daemon?.status() ?? { running: false, restarting: false, failures: 0, daemonVersion: "" },
      snapshot: ctx.snapshot,
      claudeCli: ctx.claudeCli,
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

  const timeline = new Timeline();
  const tray = createTray(ctx);
  trayHandle = tray;
  ctx.getTimeline = () => timeline.list();

  ctx.pushTimeline = (kind, title, detail) => ctx.send("timeline", timeline.push(kind, title, detail));
  const pushTimeline = ctx.pushTimeline;

  ctx.onDaemonEvent = (name, payload) => {
    const snap = ctx.snapshot;
    switch (name) {
      case "state_changed":
        break; // 快照广播已在 onEvent 主路径完成
      case "apply_result": {
        const p = payload as { region: string; profileName?: string; profileId?: number; result: string; detail: string };
        const target = p.region === "base" ? "基础配置" : p.profileName || `配置集 #${p.profileId}`;
        const labels: Record<string, string> = { changed: "已应用", noop: "无变化", partial: "部分待选文件夹", fail: "失败" };
        pushTimeline(p.result === "fail" ? "error" : "apply", `${target} · ${labels[p.result] ?? p.result}`, p.detail);
        if (p.result === "fail") sendNotification(ctx, "apply_fail", "配置应用失败", `${target}：${p.detail}`, "home");
        if (p.result === "partial") sendNotification(ctx, "pending_paths", "有项目待选文件夹", `${target}：${p.detail}`, "config");
        break;
      }
      case "config_available":
        pushTimeline("poll", "发现新配置", snap?.syncEnabled ? "等待首次确认" : "自动同步已关闭，可手动立即应用");
        sendNotification(ctx, "config_available", "有新配置可用", "点击查看并应用", "home");
        break;
      case "auth_invalid":
        pushTimeline("error", "需要重新登录", String((payload as { message?: string }).message ?? ""));
        sendNotification(ctx, "auth_invalid", "需要重新登录", "设备访问被拒绝（可能已被移出分组）", "settings");
        break;
      case "binding_removed": {
        const p = payload as { name?: string; profileId: number };
        pushTimeline("info", "配置集已被中台移除", `${p.name ?? p.profileId}（本地文件保留）`);
        sendNotification(ctx, "binding_removed", "配置集已被移除", `${p.name ?? p.profileId}，本地文件保留`, "config");
        break;
      }
      case "announcement_new": {
        // 块五 D5：critical 立即弹窗，warn/info 仅首页公告卡常规展示（数据走快照）
        const p = payload as { id: number; level: "info" | "warn" | "critical"; title: string };
        const levelLabel: Record<string, string> = { info: "通知", warn: "提醒", critical: "紧急" };
        pushTimeline("info", `新公告 · ${levelLabel[p.level] ?? p.level}`, p.title);
        if (p.level === "critical") sendNotification(ctx, "announcement_critical", "紧急公告", p.title, "home");
        break;
      }
      case "poll_error":
        pushTimeline("error", "与中台连接中断", String((payload as { message?: string }).message ?? ""));
        break; // 设计 §十：离线不弹系统通知
      case "poll_recovered":
        pushTimeline("info", "与中台连接已恢复", "");
        break;
      case "base_state": {
        const p = payload as { pending: boolean; disabled: boolean };
        if (p.pending) pushTimeline("info", "组织基础配置未就绪", "等待管理员发布");
        if (p.disabled) pushTimeline("info", "组织基础配置已暂停下发", "");
        break;
      }
      default:
        break;
    }
    tray.update();
  };

  // daemon 连拉失败 → 通知一次
  let daemonDownNotified = false;
  const origSend = ctx.send.bind(ctx);
  ctx.send = (name, payload) => {
    origSend(name, payload);
    if (name === "daemon_status") {
      const s = payload as { running: boolean; failures: number };
      if (!s.running && s.failures >= 5 && !daemonDownNotified) {
        daemonDownNotified = true;
        sendNotification(ctx, "daemon_down", "后台进程无法启动", "请打开日志目录排查", "settings");
      }
      if (s.running) daemonDownNotified = false;
      tray.update();
    }
    if (name === "snapshot") tray.update();
  };

  void boot(ctx);
});

app.on("before-quit", (e) => {
  if (!ctx || ctx.quitting) return;
  e.preventDefault();
  ctx.quitting = true;
  ctx.log.info("应用退出，停止 daemon");
  trayHandle?.destroy();
  trayHandle = null;
  Promise.resolve(ctx.daemon?.stop()).finally(() => app.quit());
});

app.on("window-all-closed", () => {
  if (ctx?.settings.get().closeBehavior === "quit") app.quit();
});
