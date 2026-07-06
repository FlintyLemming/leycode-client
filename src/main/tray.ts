import { Menu, Tray, app, nativeImage } from "electron";
import path from "node:path";
import type { DaemonProcStatus, DaemonSnapshot } from "@shared/contract";
import type { Ctx } from "./index";

export type TrayState = "normal" | "attention" | "error";

export function trayStateOf(snapshot: DaemonSnapshot | null, daemon: DaemonProcStatus): TrayState {
  if (!daemon.running && daemon.failures >= 5) return "error";
  if (!snapshot) return "normal";
  if (snapshot.authInvalid || snapshot.lastError !== "" || Object.keys(snapshot.failedFolders).length > 0) return "error";
  if (
    snapshot.configAvailable ||
    snapshot.mappingInProgress.length > 0 ||
    Object.values(snapshot.pendingScopes).some((s) => s.length > 0)
  ) {
    return "attention";
  }
  return "normal";
}

function lastSyncLabel(lastPollAt: string): string {
  if (!lastPollAt) return "尚未同步";
  const mins = Math.max(0, Math.round((Date.now() - new Date(lastPollAt).getTime()) / 60000));
  return mins === 0 ? "上次同步 刚刚" : `上次同步 ${mins} 分钟前`;
}

const ICONS: Record<TrayState, string> = {
  normal: "tray-normal.png",
  attention: "tray-drift.png",
  error: "tray-critical.png",
};

export function createTray(ctx: Ctx): { update(): void; destroy(): void } {
  const iconPath = (f: string) => path.join(__dirname, "../../resources", f);
  const tray = new Tray(nativeImage.createFromPath(iconPath(ICONS.normal)));
  tray.setToolTip("Leycode 客户端");
  tray.on("click", () => {
    ctx.win?.show();
    ctx.win?.focus();
  });

  const update = () => {
    const snap = ctx.snapshot;
    const daemon = ctx.daemon?.status() ?? { running: false, restarting: false, failures: 0, daemonVersion: "" };
    const state = trayStateOf(snap, daemon);
    tray.setImage(nativeImage.createFromPath(iconPath(ICONS[state])));
    const who = snap?.loggedIn ? `${snap.account?.displayName ?? "?"}@${snap.group?.slug ?? "?"}` : "未登录";
    tray.setToolTip(snap?.offline ? `Leycode · ${who} · 离线，等待网络恢复` : `Leycode · ${who}`);
    const menu = Menu.buildFromTemplate([
      { label: `Leycode · ${who} · ${lastSyncLabel(snap?.lastPollAt ?? "")}`, enabled: false },
      { type: "separator" },
      {
        label: "自动同步",
        type: "checkbox",
        checked: snap?.syncEnabled ?? false,
        enabled: !!snap?.loggedIn,
        click: (item) => {
          void ctx.daemon?.request("set_sync", { enabled: item.checked }).catch((err) => {
            ctx.log.warn("托盘切换同步失败", { err: String(err) });
            update(); // 还原勾选
          });
        },
      },
      {
        label: snap?.configAvailable ? "立即应用（有新配置）" : "立即应用",
        enabled: !!snap?.loggedIn && !!snap?.initialApplyConfirmed,
        click: () => {
          void ctx.daemon?.request("apply_now").catch((err) => ctx.log.warn("托盘立即应用失败", { err: String(err) }));
        },
      },
      { type: "separator" },
      { label: "显示主窗口", click: () => { ctx.win?.show(); ctx.win?.focus(); } },
      { label: "退出", click: () => app.quit() },
    ]);
    tray.setContextMenu(menu);
  };
  update();
  return { update, destroy: () => tray.destroy() };
}
