import { ipcMain, BrowserWindow } from "electron";
import { IPC, type ActionResult, type ClientState, type ProfileEditable, type ClientSettings } from "@shared/types";
import {
  getState,
  syncNow,
  applyTempOverrides,
  revertTempOverrides,
  saveSettings,
  injectCriticalAnnouncement,
} from "./state";
import { notifyAnnouncement } from "./notify";

export function registerIpc(getMainWindow: () => BrowserWindow | null): void {
  ipcMain.handle(IPC.GET_INITIAL_STATE, (): ActionResult<ClientState> => {
    return { ok: true, data: getState() };
  });

  ipcMain.handle(IPC.SYNC_NOW, (): ActionResult => {
    syncNow();
    return { ok: true };
  });

  ipcMain.handle(IPC.APPLY_TEMP_OVERRIDES, (_e, diff: Partial<ProfileEditable>): ActionResult => {
    applyTempOverrides(diff);
    return { ok: true };
  });

  ipcMain.handle(IPC.REVERT_TEMP_OVERRIDES, (): ActionResult => {
    revertTempOverrides();
    return { ok: true };
  });

  ipcMain.handle(IPC.SAVE_SETTINGS, (_e, s: ClientSettings): ActionResult => {
    saveSettings(s);
    return { ok: true };
  });

  ipcMain.handle(IPC.INJECT_CRITICAL_ANNOUNCEMENT, (): ActionResult => {
    const a = injectCriticalAnnouncement();
    notifyAnnouncement(a, getMainWindow);
    return { ok: true };
  });
}
