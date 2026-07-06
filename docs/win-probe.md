# Windows/WSL 探针使用说明

当前开发环境是 macOS，以下两个脚本请在目标 Windows（已装 WSL2 + 默认发行版）上运行，
把输出发回，用于确认客户端 main 进程的环境假设。

## 运行

1. `powershell -ExecutionPolicy Bypass -File scripts\win-probe.ps1`
   → 发回生成的 `leycode-win-probe-report.txt`
2. （装有 Node 时）`node scripts/win-probe-stdio.mjs` → 发回终端完整输出

## 验证点 ↔ 代码假设对照

| 探针段 | 验证的代码假设 | 若结果不符的后备方案 |
|---|---|---|
| `wsl -l -v raw bytes` | 默认输出为 UTF-16LE（奇数位大量 `00`） | `wsl-parse.ts` 的解码启发式已双支持，无需改动 |
| `WSL_UTF8=1 wsl -l -v` | 置该环境变量后输出 UTF-8 | 不支持则完全依赖 utf16 启发式解码（已实现） |
| `printf HOME` | `--exec /bin/sh -c` 可取到 `/home/<u>` 绝对路径 | 改用 `wsl.exe -e sh -lc 'echo $HOME'` |
| `wslpath -u C:\ / UNC` | 目录选择器所选 Windows 路径均可转 WSL 路径 | UNC 不支持则 UI 引导手输 WSL 路径（输入框已有） |
| `deploy simulation` | `mkdir -p` + `install -m 0755` 部署 daemon 可行 | 改 `cp` + `chmod` 两步 |
| `pkill availability` | 3 秒兜底 `pkill` 存在（procps 包） | 改 `kill $(pgrep -f …)` |
| `roundtrip` / `bigline` | stdio 管道按字节透传、不加 \r、不截断 | 若加 \r：daemon 侧 Scanner 需 trim；若截断：分帧改长度前缀（大改，先确认） |
| `exit-after-eof` | 关 stdin → daemon 收 EOF 退出 | 靠 3 秒 pkill 兜底（已实现） |
| `wsl-process-after-kill` | kill wsl.exe 是否传导到 WSL 内进程 | GONE=无需兜底；否则确认 pkill 兜底必要 |

## 报告回传后

对照上表逐项打勾；有不符项时改 `src/main/wsl.ts` / `src/main/daemon.ts` 对应实现（各文件头部注释标注了假设点）。

## 实测结果（2026-07-06 · Win11 专业版 26200 / WSL 2.7.3.0 / Ubuntu + docker-desktop / Node v24）

| 探针段 | 结果 | 结论 |
|---|---|---|
| `wsl -l -v raw bytes` | `20 00 4e 00 41 00…0d 00 0a 00`（无 BOM UTF-16LE + CRLF） | ✓ 解码启发式覆盖（零字节判别 + `\r?\n` 切分） |
| `WSL_UTF8=1 wsl -l -v` | 干净 UTF-8，星号行 `* Ubuntu`（另有 docker-desktop） | ✓ 主路径可用；默认发行版解析成立 |
| `printf HOME` | `/home/flintylemming` | ✓ |
| `uname -m` | `x86_64` | ✓ GOARCH=amd64 正确 |
| `wslpath -u C:\Users` / UNC | `/mnt/c/Users`、`\\wsl$\Ubuntu\home` → `/home` | ✓ 盘符与 UNC 均可转换 |
| `deploy simulation` | `DEPLOY_OK`，0755 权限正确 | ✓ mkdir+install 部署链路成立 |
| `pkill availability` | procps-ng 4.0.4 | ✓ 兜底可用 |
| `roundtrip` / `bigline`（Node） | 字节全等、尾 `…0a` 无 `\r`、2MB 全收 | ✓ JSON-lines 传输假设成立 |
| `exit-after-eof` | 退出码 0 | ✓ 关 stdin → EOF → 优雅退出成立 |
| **`wsl-process-after-kill`** | **进程存活（pgrep 命中）** | **✗ kill wsl.exe 不传导** → 已回填 plan：daemon 加 flock 单实例锁（daemon plan D10）+ 壳侧 `beforeSpawn` pkill 清孤儿（壳 plan S5/S7）；`stop()` 的 3 秒 pkill 兜底确认必要 |
| `pipe roundtrip via cat`（PowerShell） | `hello-??-123`（中文损耗） | PowerShell 管道 `$OutputEncoding` 现象，与生产无关——Node spawn 路径（上行）字节精确，以其为准 |
