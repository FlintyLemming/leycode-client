import { contextBridge, ipcRenderer } from "electron";
import { IPC, type LeycodeApi } from "@shared/types";

const api: LeycodeApi = {
  getInitialState: () => ipcRenderer.invoke(IPC.GET_INITIAL_STATE),
  syncNow: () => ipcRenderer.invoke(IPC.SYNC_NOW),
  applyTempOverrides: (diff) => ipcRenderer.invoke(IPC.APPLY_TEMP_OVERRIDES, diff),
  revertTempOverrides: () => ipcRenderer.invoke(IPC.REVERT_TEMP_OVERRIDES),
  saveSettings: (s) => ipcRenderer.invoke(IPC.SAVE_SETTINGS, s),
  injectCriticalAnnouncement: () => ipcRenderer.invoke(IPC.INJECT_CRITICAL_ANNOUNCEMENT),
  onAnnouncement: (cb) => {
    const handler = (_e: unknown, a: Parameters<typeof cb>[0]) => cb(a);
    ipcRenderer.on(IPC.ON_ANNOUNCEMENT, handler);
  },
  onSyncEvent: (cb) => {
    const handler = (_e: unknown, ev: Parameters<typeof cb>[0]) => cb(ev);
    ipcRenderer.on(IPC.ON_SYNC_EVENT, handler);
  },
  onFocusAnnouncement: (cb) => {
    const handler = (_e: unknown, id: number) => cb(id);
    ipcRenderer.on(IPC.FOCUS_ANNOUNCEMENT, handler);
  },
};

contextBridge.exposeInMainWorld("leycode", api);
