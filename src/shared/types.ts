// Leycode Companion — shared types (main + renderer).

export type OS = "macos" | "linux" | "windows";
export type AgentKind = "claude" | "codex" | "paseo";
export type AnnouncementLevel = "info" | "warn" | "critical";
export type Tier = "prime" | "lite" | "omni";
export type ProfileStatus = "draft" | "published";

export interface ClientDevice {
  deviceId: string;
  hostname: string;
  os: OS;
  userIdentifier: string;
  groupId: number;
}

export interface DaemonState {
  status: "running" | "stopped";
  lastSyncAt: string;
  appliedRevision: number;
  latestRemoteRevision: number;
  lastError: string | null;
}

export interface AliasMapping {
  alias: string;
  upstreamModel: string;
  tier: Tier;
}

export interface ManagedSettings {
  env: Record<string, string>;
  permissions: { allow: string[]; deny: string[] };
  model: string;
  disableNonessentialTraffic: boolean;
}

/** 精简版 DistributionProfile（本机视角，去掉 hub 里的 mcpServers 等可选项仍保留以备展示） */
export interface DistributionProfile {
  id: number;
  clientId: number;
  groupId: number;
  revision: number;
  status: ProfileStatus;
  checksum: string;
  createdBy: string;
  createdAt: string;
  publishedAt: string | null;
  schemaVersion: string;
  issuedAt: string;
  auth: { mode: "keyless-proxy" | "token"; anthropicAuthToken: string | null; tokenTtlSeconds: number | null };
  endpoint: { anthropicBaseUrl: string; openaiBaseUrl: string };
  env: Record<string, string>;
  models: {
    aliases: AliasMapping[];
    defaults: { ANTHROPIC_MODEL: string; ANTHROPIC_SMALL_FAST_MODEL: string };
  };
  agents: {
    claude?: { managedSettings: ManagedSettings };
    codex?: { modelProvider: string; modelProviders: Record<string, Record<string, unknown>> };
    paseo?: { providers: Record<string, Record<string, unknown>> };
  };
  systemPromptAppend: string;
  policy: { disallowedTools: string[]; permissionDeny: string[] };
}

export interface Announcement {
  id: number;
  level: AnnouncementLevel;
  title: string;
  markdown: string;
  targetGroupId: number | null;
  publishedAt: string;
  expiresAt: string | null;
  createdBy: string;
  createdAt: string;
}

/** ProfileEditable = 可被「临时修改」改动的字段子集 */
export interface ProfileEditable {
  models: {
    aliases: AliasMapping[];
    defaults: { ANTHROPIC_MODEL: string; ANTHROPIC_SMALL_FAST_MODEL: string };
  };
  systemPromptAppend: string;
  disableNonessentialTraffic: boolean;
  policy: { disallowedTools: string[]; permissionDeny: string[] };
}

export interface ModelHealth {
  alias: string;
  upstreamModel: string;
  status: "online" | "degraded" | "offline";
  note?: string;
}

export type SyncAction = "poll" | "apply" | "rollback" | "error";
export type SyncResult = "ok" | "fail" | "changed" | "noop" | "not-modified";

export interface SyncEvent {
  id: number;
  action: SyncAction;
  result: SyncResult;
  detail: string;
  createdAt: string;
}

export type NotifyLevel = "all" | "warn-critical" | "silent";

export interface ClientSettings {
  autostart: boolean;
  trayResident: boolean;
  closeBehavior: "minimize-to-tray" | "quit";
  syncIntervalSec: number;
  notifyLevel: NotifyLevel;
}

export interface ClientState {
  device: ClientDevice;
  daemon: DaemonState;
  activeProfile: DistributionProfile;
  tempOverrides: Partial<ProfileEditable> | null;
  announcements: Announcement[];
  modelHealth: ModelHealth[];
  syncEvents: SyncEvent[];
  settings: ClientSettings;
}

export type Alignment =
  | { kind: "aligned" }
  | { kind: "behind"; by: number }
  | { kind: "drift" };

/** IPC action 通用返回 */
export interface ActionResult<T = void> {
  ok: boolean;
  data?: T;
  error?: string;
}

/** IPC 通道名常量 */
export const IPC = {
  GET_INITIAL_STATE: "leycode:get-initial-state",
  SYNC_NOW: "leycode:sync-now",
  APPLY_TEMP_OVERRIDES: "leycode:apply-temp-overrides",
  REVERT_TEMP_OVERRIDES: "leycode:revert-temp-overrides",
  SAVE_SETTINGS: "leycode:save-settings",
  INJECT_CRITICAL_ANNOUNCEMENT: "leycode:inject-critical-announcement",
  ON_ANNOUNCEMENT: "leycode:on-announcement",
  ON_SYNC_EVENT: "leycode:on-sync-event",
  FOCUS_ANNOUNCEMENT: "leycode:focus-announcement",
} as const;

/** window.leycode 受控 API 形状 */
export interface LeycodeApi {
  getInitialState: () => Promise<ActionResult<ClientState>>;
  syncNow: () => Promise<ActionResult<void>>;
  applyTempOverrides: (diff: Partial<ProfileEditable>) => Promise<ActionResult<void>>;
  revertTempOverrides: () => Promise<ActionResult<void>>;
  saveSettings: (s: ClientSettings) => Promise<ActionResult<void>>;
  injectCriticalAnnouncement: () => Promise<ActionResult<void>>;
  onAnnouncement: (cb: (a: Announcement) => void) => void;
  onSyncEvent: (cb: (e: SyncEvent) => void) => void;
  onFocusAnnouncement: (cb: (id: number) => void) => void;
}
