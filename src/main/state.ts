import type {
  Announcement,
  ClientState,
  ClientSettings,
  ProfileEditable,
  SyncEvent,
} from "@shared/types";
import { IPC } from "@shared/types";
import { seedState } from "@shared/seed";
import type { WebContents } from "electron";

type Listener = (s: ClientState) => void;

let state: ClientState = structuredClone(seedState);
let nextAnnouncementId = 10000;
let nextSyncEventId = state.syncEvents.length
  ? Math.max(...state.syncEvents.map((e) => e.id)) + 1
  : 1;

const listeners = new Set<Listener>();
const announcementListeners = new Set<(a: Announcement) => void>();
const syncEventListeners = new Set<(e: SyncEvent) => void>();

// main → renderer 增量广播通道（Task 9 接入）
let getWebContents: (() => WebContents | null) | null = null;
export function setWebContentsGetter(g: () => WebContents | null): void {
  getWebContents = g;
}

function broadcast(channel: string, payload: unknown): void {
  const wc = getWebContents?.();
  if (wc) wc.send(channel, payload);
}

// 同步失败通知钩子（Task 8 接入，避免 state→notify 循环依赖）
type SyncEventHook = (ev: SyncEvent) => void;
let syncEventHook: SyncEventHook | null = null;
export function setSyncEventHook(h: SyncEventHook | null): void {
  syncEventHook = h;
}

function emit(): void {
  for (const l of listeners) l(state);
}

function nowIso(): string {
  return new Date().toISOString();
}

function pushSyncEvent(action: SyncEvent["action"], result: SyncEvent["result"], detail: string): SyncEvent {
  const ev: SyncEvent = {
    id: nextSyncEventId++,
    action,
    result,
    detail,
    createdAt: nowIso(),
  };
  state = { ...state, syncEvents: [ev, ...state.syncEvents].slice(0, 50) };
  for (const l of syncEventListeners) l(ev);
  broadcast(IPC.ON_SYNC_EVENT, ev);
  if (syncEventHook && ev.result === "fail") syncEventHook(ev);
  return ev;
}

export function getState(): ClientState {
  return state;
}

export function subscribe(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function onAnnouncement(cb: (a: Announcement) => void): () => void {
  announcementListeners.add(cb);
  return () => announcementListeners.delete(cb);
}

export function onSyncEvent(cb: (e: SyncEvent) => void): () => void {
  syncEventListeners.add(cb);
  return () => syncEventListeners.delete(cb);
}

/** 立即同步：revision 跳到最新、状态对齐、追加 apply 事件 */
export function syncNow(): void {
  const latest = state.daemon.latestRemoteRevision;
  state = {
    ...state,
    daemon: {
      ...state.daemon,
      status: "running",
      appliedRevision: latest,
      lastSyncAt: nowIso(),
      lastError: null,
    },
    activeProfile: { ...state.activeProfile, revision: latest },
  };
  pushSyncEvent("apply", "changed", `revision → ${latest}; managed-settings.json`);
  emit();
}

/** 临时应用：写入 tempOverrides，临时 revision +1 */
export function applyTempOverrides(diff: Partial<ProfileEditable>): void {
  const merged: Partial<ProfileEditable> = { ...(state.tempOverrides ?? {}), ...diff };
  state = {
    ...state,
    tempOverrides: merged,
    daemon: { ...state.daemon, appliedRevision: state.daemon.appliedRevision + 1 },
  };
  pushSyncEvent("apply", "changed", "临时覆盖已应用（仅本机）");
  emit();
}

/** 回滚临时覆盖 */
export function revertTempOverrides(): void {
  if (!state.tempOverrides) return;
  state = {
    ...state,
    tempOverrides: null,
    daemon: { ...state.daemon, appliedRevision: Math.max(0, state.daemon.appliedRevision - 1) },
  };
  pushSyncEvent("rollback", "ok", "已恢复到中台版本");
  emit();
}

/** 保存本机设置 */
export function saveSettings(s: ClientSettings): void {
  state = { ...state, settings: s };
  emit();
}

/** 开发演示：注入一条 critical 公告 */
export function injectCriticalAnnouncement(): Announcement {
  const a: Announcement = {
    id: nextAnnouncementId++,
    level: "critical",
    title: "【模拟】紧急公告演示",
    markdown:
      "这是一条由开发者点击「模拟收到 critical 公告」注入的演示公告，用于验证系统通知与托盘红点。",
    targetGroupId: state.device.groupId,
    publishedAt: nowIso(),
    expiresAt: null,
    createdBy: "demo@leycode.com",
    createdAt: nowIso(),
  };
  state = { ...state, announcements: [a, ...state.announcements] };
  for (const l of announcementListeners) l(a);
  broadcast(IPC.ON_ANNOUNCEMENT, a);
  emit();
  return a;
}
