import { clipboard, dialog, ipcMain, shell, app } from "electron";
import { join } from "node:path";
import { IPC2, type LocalSettings, type PickedFolder } from "@shared/contract";
import { ClaudeInstaller } from "./claude-cli";
import type { Ctx } from "./index";
import { winToWslPath } from "./wsl";

const DAEMON_CMDS = new Set([
  "status", "list_groups", "list_profiles", "set_group",
  "enable_binding", "commit_binding_paths", "cancel_binding", "disable_binding",
  "set_project_paths", "set_sync", "apply_now", "confirm_initial_apply", "logout",
]);

export function registerIpc(ctx: Ctx): void {
  ipcMain.handle(IPC2.GET_BOOTSTRAP, () => ctx.bootstrapOf());

  ipcMain.handle(IPC2.RETRY_WSL, async () => {
    await ctx.reboot();
    return ctx.bootstrapOf();
  });

  ipcMain.handle(IPC2.DAEMON_CMD, (_e, cmd: string, args: Record<string, unknown> = {}) => {
    if (!DAEMON_CMDS.has(cmd)) throw new Error(`未知 daemon 命令: ${cmd}`);
    if (!ctx.daemon) throw new Error("daemon 未运行");
    return ctx.daemon.request(cmd, args);
  });

  ipcMain.handle(IPC2.LOGIN_START, () => ctx.startLogin());
  ipcMain.handle(IPC2.LOGIN_CHOOSE_GROUP, (_e, groupId: number) => ctx.loginFlow?.chooseGroup(groupId));
  ipcMain.handle(IPC2.LOGIN_CANCEL, () => ctx.loginFlow?.cancel());

  ipcMain.handle(IPC2.SETTINGS_GET, () => ctx.settings.get());
  ipcMain.handle(IPC2.SETTINGS_SET, (_e, patch: Partial<LocalSettings>) => {
    const next = ctx.settings.set(patch);
    if (patch.autoLaunch !== undefined) {
      app.setLoginItemSettings({ openAtLogin: next.autoLaunch });
      ctx.log.info("开机自启已更新", { autoLaunch: next.autoLaunch });
    }
    return next;
  });

  ipcMain.handle(IPC2.PICK_FOLDER, async (): Promise<PickedFolder | null> => {
    if (!ctx.win) return null;
    const res = await dialog.showOpenDialog(ctx.win, {
      title: "选择项目文件夹（WSL 内或 Windows 盘符路径均可）",
      properties: ["openDirectory"],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const winPath = res.filePaths[0];
    const wslPath = await winToWslPath(winPath, ctx.log);
    return { winPath, wslPath };
  });

  ipcMain.handle(IPC2.OPEN_LOGS, async (_e, which: "main" | "daemon") => {
    if (which === "main") {
      await shell.openPath(join(app.getPath("userData"), "logs"));
      return;
    }
    if (!ctx.wsl?.ok) throw new Error("WSL 未就绪");
    // /home/u → \\wsl$\<distro>\home\u\.leycode\logs
    const unc = `\\\\wsl$\\${ctx.wsl.distro}${ctx.wsl.home.replaceAll("/", "\\")}\\.leycode\\logs`;
    ctx.log.info("打开 daemon 日志目录", { unc });
    await shell.openPath(unc);
  });

  ipcMain.handle(IPC2.CLAUDE_RECHECK, () => {
    if (!ctx.wsl?.ok) throw new Error("WSL 未就绪");
    return ctx.refreshClaudeCli();
  });

  ipcMain.handle(IPC2.CLAUDE_INSTALL_START, () => {
    if (!ctx.wsl?.ok) throw new Error("WSL 未就绪");
    if (ctx.claudeInstaller) throw new Error("已有安装进行中");
    const installer = new ClaudeInstaller({
      log: ctx.log,
      onLine: (line, stream) => ctx.send("claude_install_output", { line, stream }),
      onDone: (done) => {
        ctx.claudeInstaller = null;
        ctx.send("claude_install_done", done);
        const title =
          done.phase === "success" ? "Claude CLI 安装成功"
          : done.phase === "cancelled" ? "Claude CLI 安装已中断"
          : "Claude CLI 安装失败";
        ctx.pushTimeline(done.phase === "failed" ? "error" : "info", title, done.message);
      },
      recheck: () => ctx.refreshClaudeCli(),
    });
    ctx.claudeInstaller = installer;
    ctx.pushTimeline("info", "开始安装 Claude CLI", "");
    installer.start();
  });

  ipcMain.handle(IPC2.CLAUDE_INSTALL_CANCEL, () => ctx.claudeInstaller?.cancel());

  ipcMain.handle(IPC2.COPY_TEXT, (_e, text: string) => clipboard.writeText(text));
  ipcMain.handle(IPC2.GET_TIMELINE, () => ctx.getTimeline());
  ipcMain.on(IPC2.LOG_FROM_RENDERER, (_e, message: string, stack?: string) => {
    ctx.log.child("renderer").error(message, { stack: stack?.slice(0, 2000) });
  });
}
