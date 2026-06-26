import { app, BrowserWindow, shell } from "electron";
import path from "node:path";
import { createTray, updateTrayIcon } from "./tray";
import type { Alignment } from "@shared/types";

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

  // 关窗行为：默认最小化到托盘（Task 8 接入 settings.closeBehavior 后细化）
  win.on("close", (e) => {
    e.preventDefault();
    win.hide();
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
  tray = createTray(
    () => mainWindow,
    () => {
      // onSyncNow 占位，Task 7 接 state
      console.log("[tray] 立即同步（占位）");
    },
  );

  // 临时调用一次，避免未使用告警；Task 8 会用真实状态驱动
  const _alignment: Alignment = { kind: "aligned" };
  if (tray) updateTrayIcon(tray, _alignment, false);
});

app.on("window-all-closed", () => {
  // 常驻托盘，不退出
});
