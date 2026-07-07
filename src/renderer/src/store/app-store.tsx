import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Bootstrap, ClaudeCliStatus, DaemonSnapshot, LeycodeApi, LoginState, TimelineEvent } from "@shared/contract";
import { derivePhase, type AppPhase } from "./derive";

interface AppStore {
  api: LeycodeApi | null;
  boot: Bootstrap | null;
  snapshot: DaemonSnapshot | null;
  login: LoginState;
  timeline: TimelineEvent[];
  phase: AppPhase;
  claudeCli: ClaudeCliStatus | null;
  /** 安装对话框开合放 store：首页提示卡与设置页共用同一入口 */
  claudeInstallOpen: boolean;
  setClaudeInstallOpen(open: boolean): void;
  refreshBootstrap(): Promise<void>;
}

const AppCtx = createContext<AppStore | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const api = useMemo(() => window.leycode ?? null, []);
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [snapshot, setSnapshot] = useState<DaemonSnapshot | null>(null);
  const [login, setLogin] = useState<LoginState>({ phase: "idle" });
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [claudeCli, setClaudeCli] = useState<ClaudeCliStatus | null>(null);
  const [claudeInstallOpen, setClaudeInstallOpen] = useState(false);

  const refreshBootstrap = useCallback(async () => {
    if (!api) return;
    const b = await api.getBootstrap();
    setBoot(b);
    if (b.snapshot) setSnapshot(b.snapshot);
    setClaudeCli(b.claudeCli);
  }, [api]);

  useEffect(() => {
    if (!api) return;
    void refreshBootstrap();
    void api.system.getTimeline().then(setTimeline);
    const subs = [
      api.on("snapshot", (s) => {
        setSnapshot(s);
        setLogin((l) => (s.loggedIn && l.phase !== "idle" ? { phase: "idle" } : l));
      }),
      api.on("login_state", setLogin),
      api.on("wsl_status", () => void refreshBootstrap()),
      api.on("daemon_status", () => void refreshBootstrap()),
      api.on("timeline", (ev) => setTimeline((t) => [ev, ...t].slice(0, 50))),
      api.on("claude_cli_status", setClaudeCli),
    ];
    const onError = (e: ErrorEvent) => api.system.reportError(e.message, e.error?.stack);
    window.addEventListener("error", onError);
    return () => {
      subs.forEach((u) => u());
      window.removeEventListener("error", onError);
    };
  }, [api, refreshBootstrap]);

  const phase = derivePhase(api !== null, boot, snapshot, login);
  const value = useMemo(
    () => ({ api, boot, snapshot, login, timeline, phase, claudeCli, claudeInstallOpen, setClaudeInstallOpen, refreshBootstrap }),
    [api, boot, snapshot, login, timeline, phase, claudeCli, claudeInstallOpen, refreshBootstrap],
  );
  return <AppCtx.Provider value={value}>{children}</AppCtx.Provider>;
}

export function useApp(): AppStore {
  const v = useContext(AppCtx);
  if (!v) throw new Error("useApp 须在 AppProvider 内使用");
  return v;
}

/** 统一动作封装：错误 → toast。 */
export function useAction() {
  return useCallback(async <T,>(fn: () => Promise<T>, onError: (msg: string) => void): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, []);
}
