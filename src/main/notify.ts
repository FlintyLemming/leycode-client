import type { Announcement } from "@shared/types";
import type { BrowserWindow } from "electron";

export function notifyAnnouncement(_a: Announcement, _getWin: () => BrowserWindow | null): void {
  // Task 8 实现
}

export function notifySyncError(_ev: import("@shared/types").SyncEvent, _getWin: () => BrowserWindow | null): void {
  // Task 8 实现
}
