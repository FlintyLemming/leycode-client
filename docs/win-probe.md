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
