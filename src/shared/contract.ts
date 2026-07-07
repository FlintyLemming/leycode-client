/**
 * main ↔ preload ↔ renderer 的完整契约（TS 侧单一事实源）。
 * daemon 侧对应 Go 结构定义在 daemon/internal/core/snapshot.go，
 * 两侧以《plans/2026-07-05-leycode-daemon/00-overview.md》附录 A 为准，改动必须同步。
 */

// ---------- daemon 快照 ----------

export type ApplyResultKind = "changed" | "noop" | "partial" | "fail";

export interface SnapAccount {
  displayName: string;
  email: string;
}

export interface SnapGroup {
  id: number;
  slug: string;
  name: string;
}

export interface SnapBinding {
  profileId: number;
  tool: "claude";
  name: string;
  slug: string;
}

export interface SnapProject {
  slug: string;
  name: string;
  targetHint: string;
  enabled: boolean;
}

/** 块五 §4.4：中台下发的 active 公告（服务端已按生效口径 + 定向过滤）。 */
export interface SnapAnnouncement {
  id: number;
  level: "info" | "warn" | "critical";
  title: string;
  body: string;
  publishedAt: string;
  expiresAt: string | null;
}

export interface SnapApplied {
  revisionId: number | null;
  checksum: string;
  appliedAt: string;
}

export interface DaemonSnapshot {
  daemonVersion: string;
  loggedIn: boolean;
  serverUrl: string;
  deviceId: string;
  account: SnapAccount | null;
  group: SnapGroup | null;
  syncEnabled: boolean;
  initialApplyConfirmed: boolean;
  bindings: SnapBinding[];
  /** key = "<profileId>:<slug>" */
  projectPaths: Record<string, string[]>;
  /** key = "<profileId>" */
  profileProjects: Record<string, SnapProject[]>;
  lastApply: { base: SnapApplied | null; groups: Record<string, SnapApplied> };
  announcements: SnapAnnouncement[];
  pendingScopes: Record<string, string[]>;
  /** key = "<profileId|base>:<slug>|<root>" → 错误消息 */
  failedFolders: Record<string, string>;
  mappingInProgress: number[];
  lastSeenEtag: string;
  lastPollAt: string;
  basePending: boolean;
  baseDisabled: boolean;
  configAvailable: boolean;
  offline: boolean;
  authInvalid: boolean;
  lastError: string;
}

export interface DeviceProfileOption {
  id: number;
  name: string;
  slug: string;
  updatedAt: string;
  distributionEnabled: boolean;
  bound: boolean;
}

export interface DeviceGroupOption {
  id: number;
  slug: string;
  name: string;
  role?: string;
}

export interface EnableBindingResult {
  profileId: number;
  name: string;
  slug: string;
  projects: SnapProject[];
  distributionPaused: boolean;
}

// ---------- 本机设置（Windows 侧，非机密） ----------

export interface LocalSettings {
  hubUrl: string;
  autoLaunch: boolean;
  closeBehavior: "minimize" | "quit";
  notifyLevel: "all" | "important" | "silent";
}

// ---------- 引导 / 进程状态 ----------

export interface WslStatus {
  ok: boolean;
  distro: string;
  home: string;
  error: string;
}

export interface DaemonProcStatus {
  running: boolean;
  restarting: boolean;
  /** 连续拉起失败次数（≥5 转错误态） */
  failures: number;
  daemonVersion: string;
}

// ---------- Claude CLI（WSL 内；设计 specs/2026-07-07-claude-cli-detect-install-design.md） ----------

/** 官方安装脚本地址：main 的包装脚本与 renderer 确认页共用。 */
export const CLAUDE_INSTALL_SH_URL = "https://claude.ai/install.sh";

/** 确认页展示用的官方一行式命令（实际执行为 main 侧分阶段包装，等效且带进度）。 */
export const CLAUDE_INSTALL_COMMAND = `curl -fsSL ${CLAUDE_INSTALL_SH_URL} | bash`;

export interface ClaudeCliStatus {
  /** 检测进行中（boot 触发或手动重检） */
  checking: boolean;
  installed: boolean;
  /** 解析自 `claude --version`，未安装/解析失败为 "" */
  version: string;
  /** `command -v claude` 结果，未安装为 "" */
  path: string;
  /** 检测过程本身失败（wsl 调用异常/超时）；「未安装」不算 error */
  error: string;
}

export type ClaudeInstallPhase = "running" | "success" | "failed" | "cancelled";

export interface ClaudeInstallDone {
  phase: Exclude<ClaudeInstallPhase, "running">;
  /** 被 kill（中断/超时）时可能为 null */
  exitCode: number | null;
  message: string;
}

export interface Bootstrap {
  appVersion: string;
  settings: LocalSettings;
  /** null = 探测进行中 */
  wsl: WslStatus | null;
  daemon: DaemonProcStatus;
  snapshot: DaemonSnapshot | null;
  /** null = WSL 未就绪，无从检测 */
  claudeCli: ClaudeCliStatus | null;
}

// ---------- 登录流程 ----------

export type LoginPhase = "idle" | "waiting_browser" | "select_group" | "registering" | "done" | "error";

export interface LoginState {
  phase: LoginPhase;
  groups?: DeviceGroupOption[];
  error?: string;
}

// ---------- 本地事件时间线（内存 50 条，不持久化） ----------

export interface TimelineEvent {
  id: number;
  at: string; // ISO
  kind: "apply" | "restore" | "error" | "poll" | "info";
  title: string;
  detail: string;
}

// ---------- main → renderer 事件 ----------

export interface ApplyResultEvent {
  region: "base" | "group";
  profileId?: number;
  profileName?: string;
  result: ApplyResultKind;
  detail: string;
}

export interface ClientEvents {
  snapshot: DaemonSnapshot;
  login_state: LoginState;
  daemon_status: DaemonProcStatus;
  wsl_status: WslStatus;
  timeline: TimelineEvent;
  focus_tab: { tab: "home" | "config" | "settings" };
  apply_result: ApplyResultEvent;
  config_available: Record<string, never>;
  auth_invalid: { message: string };
  binding_removed: { profileId: number; name: string };
  claude_cli_status: ClaudeCliStatus;
  claude_install_output: { line: string; stream: "stdout" | "stderr" };
  claude_install_done: ClaudeInstallDone;
}

export type ClientEventName = keyof ClientEvents;

// ---------- IPC 频道 ----------

export const IPC2 = {
  GET_BOOTSTRAP: "leycode2:getBootstrap",
  RETRY_WSL: "leycode2:retryWsl",
  DAEMON_CMD: "leycode2:daemonCmd",
  LOGIN_START: "leycode2:loginStart",
  LOGIN_CHOOSE_GROUP: "leycode2:loginChooseGroup",
  LOGIN_CANCEL: "leycode2:loginCancel",
  SETTINGS_GET: "leycode2:settingsGet",
  SETTINGS_SET: "leycode2:settingsSet",
  PICK_FOLDER: "leycode2:pickFolder",
  OPEN_LOGS: "leycode2:openLogs",
  COPY_TEXT: "leycode2:copyText",
  GET_TIMELINE: "leycode2:getTimeline",
  LOG_FROM_RENDERER: "leycode2:logFromRenderer",
  CLAUDE_RECHECK: "leycode2:claudeRecheck",
  CLAUDE_INSTALL_START: "leycode2:claudeInstallStart",
  CLAUDE_INSTALL_CANCEL: "leycode2:claudeInstallCancel",
  EVENT: "leycode2:event",
} as const;

export interface PickedFolder {
  winPath: string;
  wslPath: string;
}

// ---------- window.leycode ----------

export interface LeycodeApi {
  getBootstrap(): Promise<Bootstrap>;
  retryWsl(): Promise<Bootstrap>;
  daemon: {
    status(): Promise<DaemonSnapshot>;
    listProfiles(): Promise<{ profiles: DeviceProfileOption[] }>;
    listGroups(): Promise<{ groups: DeviceGroupOption[] }>;
    setGroup(groupId: number): Promise<DaemonSnapshot>;
    enableBinding(profileId: number): Promise<EnableBindingResult>;
    commitBindingPaths(profileId: number, projectPaths: Record<string, string[]>): Promise<DaemonSnapshot>;
    cancelBinding(profileId: number): Promise<DaemonSnapshot>;
    disableBinding(profileId: number): Promise<DaemonSnapshot>;
    setProjectPaths(profileId: number, slug: string, paths: string[]): Promise<DaemonSnapshot>;
    setSync(enabled: boolean): Promise<DaemonSnapshot>;
    applyNow(profileId?: number): Promise<DaemonSnapshot>;
    confirmInitialApply(): Promise<DaemonSnapshot>;
    logout(): Promise<DaemonSnapshot>;
  };
  login: {
    start(): Promise<void>;
    chooseGroup(groupId: number): Promise<void>;
    cancel(): Promise<void>;
  };
  settings: {
    get(): Promise<LocalSettings>;
    set(patch: Partial<LocalSettings>): Promise<LocalSettings>;
  };
  claudeCli: {
    recheck(): Promise<ClaudeCliStatus>;
    /** 已有安装进行中 / WSL 未就绪 → reject */
    installStart(): Promise<void>;
    /** 无安装进行中 → 幂等静默 */
    installCancel(): Promise<void>;
  };
  system: {
    pickFolder(): Promise<PickedFolder | null>;
    openLogsDir(which: "main" | "daemon"): Promise<void>;
    copyText(text: string): Promise<void>;
    getTimeline(): Promise<TimelineEvent[]>;
    reportError(message: string, stack?: string): void;
  };
  on<K extends ClientEventName>(name: K, cb: (payload: ClientEvents[K]) => void): () => void;
}

declare global {
  interface Window {
    leycode?: LeycodeApi;
  }
}
