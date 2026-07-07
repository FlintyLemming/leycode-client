import { Notification } from "electron";
import type { LocalSettings } from "@shared/contract";
import type { Ctx } from "./index";

export type NotifyKind =
  | "config_available"
  | "apply_fail"
  | "pending_paths"
  | "auth_invalid"
  | "binding_removed"
  | "daemon_down"
  | "announcement_critical";

const IMPORTANT: ReadonlySet<NotifyKind> = new Set([
  "apply_fail", "pending_paths", "auth_invalid", "daemon_down", "announcement_critical",
]);

export function shouldNotify(level: LocalSettings["notifyLevel"], kind: NotifyKind): boolean {
  if (level === "silent") return false;
  if (level === "important") return IMPORTANT.has(kind);
  return true;
}

export function sendNotification(ctx: Ctx, kind: NotifyKind, title: string, body: string, tab: "home" | "config" | "settings"): void {
  const level = ctx.settings.get().notifyLevel;
  ctx.log.child("notify").info(title, { kind, level, body });
  if (!shouldNotify(level, kind) || !Notification.isSupported()) return;
  const n = new Notification({ title, body });
  n.on("click", () => {
    ctx.win?.show();
    ctx.win?.focus();
    ctx.send("focus_tab", { tab });
  });
  n.show();
}
