import { Notification, BrowserWindow } from "electron";
import { IPC, type Announcement, type SyncEvent } from "@shared/types";
import { getState } from "./state";

function shouldNotify(level: Announcement["level"]): boolean {
  const { notifyLevel } = getState().settings;
  if (notifyLevel === "silent") return false;
  if (notifyLevel === "warn-critical") return level === "warn" || level === "critical";
  return true;
}

export function notifyAnnouncement(
  a: Announcement,
  getWin: () => BrowserWindow | null,
): void {
  if (!shouldNotify(a.level)) return;
  if (!Notification.isSupported()) return;
  const n = new Notification({
    title: a.level === "critical" ? `[紧急] ${a.title}` : a.title,
    body: a.markdown,
    urgency: a.level === "critical" ? "critical" : "normal",
  });
  n.on("click", () => {
    const win = getWin();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send(IPC.FOCUS_ANNOUNCEMENT, a.id);
    }
  });
  n.show();
}

export function notifySyncError(ev: SyncEvent, getWin: () => BrowserWindow | null): void {
  if (!Notification.isSupported()) return;
  if (!shouldNotify("warn")) return;
  const n = new Notification({
    title: "同步失败",
    body: ev.detail,
    urgency: "normal",
  });
  n.on("click", () => {
    const win = getWin();
    if (win) {
      win.show();
      win.focus();
    }
  });
  n.show();
}
