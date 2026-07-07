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
  claudeCli: {
    recheck: () => ipcRenderer.invoke(IPC2.CLAUDE_RECHECK),
    installStart: () => ipcRenderer.invoke(IPC2.CLAUDE_INSTALL_START),
    installCancel: () => ipcRenderer.invoke(IPC2.CLAUDE_INSTALL_CANCEL),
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
