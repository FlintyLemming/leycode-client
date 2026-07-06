/**
 * WSL 探测 / 路径转换 / daemon 部署（设计 §4.1 步骤 2-3）。
 * 环境假设（探针验证项，见 docs/win-probe.md）：
 *  A1: WSL_UTF8=1 使 wsl.exe 输出 UTF-8（不生效也有 utf16 解码兜底）
 *  A2: 默认发行版 = `wsl -l -v` 星号行
 *  A3: `wslpath -u` 支持盘符路径与 \\wsl$ UNC
 *  A4: `install -m 0755` 在默认发行版可用
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { app } from "electron";
import type { WslStatus } from "@shared/contract";
import type { Logger } from "./log";
import { decodeWslOutput, parseDaemonVersion, parseWslList } from "./wsl-parse";

export const daemonBinName = "leycode-daemon-linux-x64";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function runWsl(args: string[], log: Logger, timeoutMs = 15000): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      "wsl.exe",
      args,
      {
        encoding: "buffer",
        timeout: timeoutMs,
        windowsHide: true,
        env: { ...process.env, WSL_UTF8: "1" },
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const res: RunResult = {
          code: err ? (typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : -1) : 0,
          stdout: decodeWslOutput(stdout as unknown as Buffer),
          stderr: decodeWslOutput(stderr as unknown as Buffer),
        };
        log.debug("wsl.exe 调用", {
          args,
          code: res.code,
          stdout: res.stdout.slice(0, 500),
          stderr: res.stderr.slice(0, 500),
          err: err ? String(err) : "",
        });
        resolve(res);
      },
    );
  });
}

export async function detectWsl(log: Logger): Promise<WslStatus> {
  if (process.platform !== "win32") {
    return { ok: false, distro: "", home: "", error: "当前系统不是 Windows（开发模式下仅可查看引导页）" };
  }
  const list = await runWsl(["-l", "-v"], log);
  if (list.code !== 0) {
    return { ok: false, distro: "", home: "", error: `未检测到可用的 WSL（退出码 ${list.code}）。${(list.stderr || list.stdout).trim()}` };
  }
  const distros = parseWslList(list.stdout);
  const def = distros.find((d) => d.isDefault) ?? distros[0];
  if (!def) {
    return { ok: false, distro: "", home: "", error: "未找到任何 WSL 发行版，请先安装（wsl --install）" };
  }
  const home = await runWsl(["--exec", "/bin/sh", "-c", 'printf %s "$HOME"'], log);
  const homePath = home.stdout.trim();
  if (home.code !== 0 || !homePath.startsWith("/")) {
    return { ok: false, distro: def.name, home: "", error: `无法获取 WSL 用户 home（退出码 ${home.code}）` };
  }
  log.info("WSL 探测成功", { distro: def.name, home: homePath });
  return { ok: true, distro: def.name, home: homePath, error: "" };
}

export async function winToWslPath(winPath: string, log: Logger): Promise<string> {
  const res = await runWsl(["-e", "wslpath", "-u", winPath], log);
  const p = res.stdout.trim();
  if (res.code !== 0 || !p.startsWith("/")) {
    throw new Error(`路径无法转换为 WSL 路径: ${winPath}（${(res.stderr || res.stdout).trim()}）`);
  }
  return p;
}

export function daemonResourcePath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "daemon", daemonBinName)
    : join(app.getAppPath(), "resources", "daemon", daemonBinName);
}

const daemonTarget = "~/.leycode/bin/leycode-daemon";

export async function deployDaemon(
  appVersion: string,
  home: string,
  log: Logger,
): Promise<{ deployed: boolean; version: string }> {
  const abs = `${home}/.leycode/bin/leycode-daemon`;
  const cur = await runWsl(["--exec", abs, "--version"], log);
  const curVer = cur.code === 0 ? parseDaemonVersion(cur.stdout) : "";
  if (curVer === appVersion) {
    log.info("daemon 版本一致，跳过部署", { version: curVer });
    return { deployed: false, version: curVer };
  }
  const srcWsl = await winToWslPath(daemonResourcePath(), log);
  const inst = await runWsl(
    ["-e", "sh", "-c", `mkdir -p ~/.leycode/bin && install -m 0755 '${srcWsl.replace(/'/g, `'\\''`)}' ${daemonTarget}`],
    log,
    60000,
  );
  if (inst.code !== 0) {
    throw new Error(`daemon 部署失败（退出码 ${inst.code}）: ${(inst.stderr || inst.stdout).trim()}`);
  }
  log.info("daemon 已部署", { from: curVer || "（无）", to: appVersion });
  return { deployed: true, version: appVersion };
}

export function daemonSpawnArgs(home: string): string[] {
  return ["--exec", `${home}/.leycode/bin/leycode-daemon`, "--stdio"];
}
