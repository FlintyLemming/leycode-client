import { Tray, Menu, BrowserWindow, nativeImage } from "electron";
import path from "node:path";
import type { Alignment } from "@shared/types";

let tray: Tray | null = null;

/** 根据对齐状态选择托盘图标 */
function trayIconFor(alignment: Alignment, hasUnreadCritical: boolean): string {
  if (hasUnreadCritical) return path.join(__dirname, "../../resources/tray-critical.png");
  if (alignment.kind === "drift") return path.join(__dirname, "../../resources/tray-drift.png");
  return path.join(__dirname, "../../resources/tray-normal.png");
}

export function createTray(getMainWindow: () => BrowserWindow | null, onSyncNow: () => void): Tray {
  const iconPath = path.join(__dirname, "../../resources/tray-normal.png");
  const image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) {
    // 平台不支持或图片缺失时 graceful 降级：用 1x1 占位
    console.warn("[tray] 图标加载失败，使用空图标降级");
  }
  tray = new Tray(image);
  tray.setToolTip("Leycode Companion");

  const menu = Menu.buildFromTemplate([
    {
      label: "显示主窗口",
      click: () => {
        const win = getMainWindow();
        if (win) {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        }
      },
    },
    {
      label: "立即同步配置",
      click: () => onSyncNow(),
    },
    { type: "separator" },
    {
      label: "关于",
      click: () => {
        const win = getMainWindow();
        if (win) {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        }
      },
    },
    { type: "separator" },
    {
      label: "退出",
      role: "quit",
    },
  ]);
  tray.setContextMenu(menu);

  tray.on("click", () => {
    const win = getMainWindow();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });

  return tray;
}

/** 更新托盘图标（状态变色） */
export function updateTrayIcon(t: Tray, alignment: Alignment, hasUnreadCritical: boolean): void {
  const p = trayIconFor(alignment, hasUnreadCritical);
  const img = nativeImage.createFromPath(p);
  if (!img.isEmpty()) t.setImage(img);
}
