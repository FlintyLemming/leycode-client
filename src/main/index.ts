import { app, BrowserWindow, shell } from "electron";
import path from "node:path";
import { createTray, updateTrayIcon } from "./tray";
import { registerIpc } from "./ipc";
import {
  getState,
  subscribe,
  syncNow,
  setWebContentsGetter,
  setSyncEventHook,
} from "./state";
import { notifySyncError } from "./notify";
import { computeAlignment, hasUnreadCritical } from "@shared/selectors";

let mainWindow: BrowserWindow | null = null;
let tray: ReturnType<typeof createTray> | null = null;

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 960,
    height: 640,
    minWidth: 720,
    minHeight: 480,
    show: false,
    autoHideMenuBar: true,
    title: "Leycode Companion",
    icon: path.join(__dirname, "../../resources/icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.mjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.on("ready-to-show", () => {
    win.show();
  });

  // 关窗行为受 settings 约束：托盘常驻 + 最小化到托盘 → 隐藏；否则放行退出
  win.on("close", (e) => {
    const { closeBehavior, trayResident } = getState().settings;
    if (trayResident && closeBehavior === "minimize-to-tray") {
      e.preventDefault();
      win.hide();
    }
    // 否则放行，窗口关闭 → window-all-closed 按 trayResident 决定是否退出
  });

  // 外链用系统浏览器打开
  win.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url);
    return { action: "deny" };
  });

  // electron-vite dev 与 build 的 renderer 路径不同
  if (process.env["ELECTRON_RENDERER_URL"]) {
    win.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    win.loadFile(path.join(__dirname, "../renderer/index.html"));
  }

  return win;
}

app.whenReady().then(() => {
  // 单例锁
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  mainWindow = createWindow();

  // main → renderer 增量广播通道
  setWebContentsGetter(() => mainWindow?.webContents ?? null);

  // 同步失败 → 系统通知（回调注入，避免 state→notify 循环依赖）
  setSyncEventHook((ev) => notifySyncError(ev, () => mainWindow));

  // IPC 接线
  registerIpc(() => mainWindow);

  // 托盘：立即同步接到真 state
  tray = createTray(() => mainWindow, () => syncNow());

  // 状态变化驱动托盘图标变色
  const refreshTray = () => {
    if (!tray) return;
    const s = getState();
    updateTrayIcon(tray, computeAlignment(s), hasUnreadCritical(s));
  };
  subscribe(refreshTray);
  refreshTray();
});

app.on("window-all-closed", () => {
  // 托盘非常驻时，关窗即退出
  const { trayResident } = getState().settings;
  if (!trayResident) {
    app.quit();
  }
});
