# Leycode 客户端（Windows + WSL）

Windows 托盘 + 主窗口应用：登录 Leycode 中台、登记设备，把组织下发的 Claude Code
配置落到 WSL 侧（~/.claude 与各项目目录）。架构：Electron（Windows 壳）+ Go daemon
（WSL 内单二进制，`wsl.exe --exec` 子进程，stdio JSON-lines）。

设计文档：docs/superpowers/specs/2026-07-04-leycode-client-design.md
实现计划：docs/superpowers/plans/2026-07-05-leycode-daemon/ · 2026-07-05-leycode-electron-shell/（各目录 00-overview.md 起读）

## 开发

- 依赖：Node ≥ 20、Go ≥ 1.22、（打包时）electron-builder。
- 中台：本仓库默认连 http://127.0.0.1:3000（leycode-hub `pnpm dev`）；登录页可改地址。
- `npm run dev` — macOS/无 WSL 环境会停在「未检测到 WSL」引导页（预期，用于 UI 调试）。
- `npm test` / `cd daemon && go test ./...` — 全部单测不依赖 Windows。
- `npm run dist:win` — 交叉编译 daemon + 打 win x64 portable。

## 日志（排障第一入口）

| 侧 | 位置 | 打开方式 |
|---|---|---|
| Windows main | `%APPDATA%/leycode-client/logs/main-YYYY-MM-DD.log` | 设置 → 关于 → Windows 日志 |
| WSL daemon | `~/.leycode/logs/daemon-YYYY-MM-DD.log` | 设置 → 关于 → WSL 日志（\\wsl$ 路径） |

JSON lines；保留 14 天；token 值一律脱敏。反馈问题请附两侧当日日志 +
复现步骤 + 设置页「关于」截图。daemon 状态文件：`~/.leycode/state.json`（0600，含设备令牌，勿外发全文）。

## Windows 环境探针

首次在新机器验证前先跑 `scripts/win-probe.ps1` 与 `scripts/win-probe-stdio.mjs`
（见 docs/win-probe.md），把报告发回。

## 手测清单（Windows + WSL 真机）

首装与登录：
- [ ] 无 WSL 机器：显示安装引导，「重新检测」可用，不 crash
- [ ] 首启：daemon 自动部署到 ~/.leycode/bin 并拉起（日志可见版本比对）
- [ ] 浏览器登录：多组账号出选组页；单组直落；零组提示联系管理员
- [ ] 登记完成进入三 tab；state.json 出现且 0600；Windows 侧无令牌落盘

同步闭环：
- [ ] 首个 200 弹「应用初始配置？」；确认后 ~/.claude 落盘、settings.json 0600 且真实 key 已注入
- [ ] hub 发布新版本 → 自动同步开：≤ wait 秒内落盘 + 通知；关：首页/托盘提示「有新配置」，立即应用生效
- [ ] 启用配置集向导：项目未全选文件夹时「启用」置灰；多文件夹项目两处均落盘
- [ ] hub 给配置集新增项目：托盘橙点 + 通知，配置页补选后自动补落，回执 partial→changed（hub 设备页可核）
- [ ] 停用配置集：确认框明示不清理；本地文件确实保留
- [ ] 移出分组：一个轮询周期内弹「需要重新登录」，重登后恢复

Claude CLI：
- [ ] 干净 WSL：首页出提示卡；「安装…」弹确认框显示完整命令；同意后立即出现分阶段输出与每 3 秒的组件下载进度（约 250MB），完成后版本上屏、提示卡消失
- [ ] 安装中点「中断安装」：脚本进程停（WSL 内 pgrep -f leycode-claude-install 为空）、状态=已中断、可重试
- [ ] 断网点安装：curl 报错即失败提示；或长挂 30 分钟后报「安装超时」
- [ ] WSL 无 curl：失败提示含「sudo apt install curl」
- [ ] 已装机器：启动后设置页直接显示 vX.Y.Z；「重新检测」可用；首页无提示卡
- [ ] 安装中点 ×：弹「中断并关闭？」，确认后无后台残留

异常与生命周期：
- [ ] 断网：托盘悬停显示离线，不弹通知；恢复自动继续
- [ ] apply 失败（把项目文件夹改只读）：通知 + 配置页标红 + hub 审计 fail；恢复权限后「立即应用」成功
- [ ] 托盘退出：wsl 内 leycode-daemon 进程消失（EOF 或 3 秒 pkill）
- [ ] 关窗=最小化到托盘；设置改「退出」后关窗即退
- [ ] 开机自启开关生效（注册表 Run 项）
- [ ] 双开：第二实例聚焦已有窗口
