import type { Bootstrap, DaemonSnapshot, LoginState } from "@shared/contract";

export type AppPhase =
  | "no-bridge"
  | "booting"
  | "wsl-missing"
  | "daemon-down"
  | "login"
  | "login-flow"
  | "select-group"
  | "registering"
  | "main";

export function derivePhase(
  hasBridge: boolean,
  boot: Bootstrap | null,
  snapshot: DaemonSnapshot | null,
  login: LoginState,
): AppPhase {
  if (!hasBridge) return "no-bridge";
  if (!boot || !boot.wsl) return "booting";
  if (!boot.wsl.ok) return "wsl-missing";
  if (login.phase === "select_group") return "select-group";
  if (login.phase === "registering") return "registering";
  if (login.phase === "waiting_browser") return "login-flow";
  if (!boot.daemon.running && boot.daemon.failures >= 5) return "daemon-down";
  const snap = snapshot ?? boot.snapshot;
  if (!snap) return "booting";
  return snap.loggedIn ? "main" : "login";
}
