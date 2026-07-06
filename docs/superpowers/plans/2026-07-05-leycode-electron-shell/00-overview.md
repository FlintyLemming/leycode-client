# Leycode 客户端 Electron 壳 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 本计划拆分为多个部分文件，任务索引见下文。

**Goal:** 把 mock Electron 工程演进为正式客户端 Windows 壳：WSL 检测与 daemon 部署、浏览器回环 + PKCE 登录与设备登记、三 tab UI（首页/配置/设置）、托盘三态与系统通知、electron-builder 打包（附带 daemon ELF）。

**Architecture:** Electron main 负责 WSL/daemon 生命周期、登录（session_token 仅内存）、系统集成；renderer 只经 preload `window.leycode` 契约取数（daemon 命令镜像 + 事件订阅）。daemon 是 `wsl.exe --exec` 子进程，stdio JSON-lines 通信（契约 = daemon plan 附录 A，本 plan Task S2 的 `src/shared/contract.ts` 是 TS 侧单一事实源）。开发机是 macOS：所有自动化测试（vitest）不依赖 Windows；Windows 事实经 Task S1 探针脚本由用户实测回传。

**Tech Stack:** electron-vite + Electron 33 + React 18 + TS + Tailwind（沿 mock）；vitest；electron-builder（win x64 portable）。

**前置：** 建议先完成《plans/2026-07-05-leycode-daemon/》（本 plan 的 S5/S7 需要 daemon 二进制或其协议行为；纯开发期可用 `go run` 或假 daemon 脚本）。Task S1 无前置、应最先执行（用户拿去 Windows 跑需要时间）。

## Global Constraints

- **运行日志是一等需求**：main 进程写 `<userData>/logs/main-YYYY-MM-DD.log`（JSON lines），保留 14 天；每次 wsl.exe 调用（参数/退出码/截断输出）、daemon 生命周期事件、daemon stderr、登录流程步骤、IPC 错误、renderer 上报错误都必须落日志。设置页提供「打开日志目录」（Windows 侧与 WSL 侧）。
- **令牌隔离**：`session_token`/`device_token`/`newapiToken` 永不写入 Windows 文件系统与日志（日志字段名含 token/secret 的值一律脱敏为 `«redacted»`）。
- **stdio 契约**：与 daemon plan 附录 A 逐字段一致——请求 `{id, cmd, ...args}`（camelCase args、snake_case cmd）、响应 `{id, ok, data|error:{code,message}}`、事件 `{event, ...payload}`。
- **hub wire camelCase**；`/cli-login` 页查询参数是 **snake_case**（`callback`/`code_challenge`/`state`，已核对 hub `apps/web/src/pages/cli-login.tsx`）；callback 白名单 `^http://127\.0\.0\.1:\d{1,5}/[a-z]*$`。
- UI 简体中文；**不显示 revision 版本号**；沿 mock 视觉（Geist token、shadcn 风格 `components/ui`、lucide 图标）。
- 非 Electron / 无 `window.leycode` 环境优雅降级（沿 mock 取舍，不白屏）。
- 本期不做：公告协议（仅 UI 占位）、模型状态、临时覆盖、多 WSL 发行版、自动更新、i18n、Windows 服务。
- 每任务 `npm run typecheck && npm test` 通过后才 commit；commit 前缀 `feat(shell):` / `test(shell):` / `chore:` / `docs:`。
- mock 代码删除范围以任务清单为准（mock 冻结在 `feat/leycode-companion-mock` 分支，main 上按需删改无兼容负担）。

## 探针实测回填（2026-07-06 · Win11 26200 / WSL 2.7.3 / Ubuntu）

Task S1 探针已在目标 Windows 实测（结果详见 `docs/win-probe.md`）。已回填本 plan：**kill wsl.exe 不会连带终止 WSL 内进程** → S5 `DaemonClient` 增加 `beforeSpawn` 钩子、S7 传入 pkill 清孤儿（daemon 侧另有 flock 单实例锁，见 daemon plan D10）。其余假设全部证实（`WSL_UTF8=1` 生效、无 BOM UTF-16LE+CRLF 解码、UNC wslpath、install 部署、pkill 存在、stdio 字节透传/EOF 退出/大行不截断）。注意 PowerShell 管道对中文有编码损耗（探针 `hello-??-123`），但 Node spawn 管道字节精确——生产路径（Electron spawn）不受影响。

## 任务索引（按顺序执行；S1 应最先交付给用户拿去 Windows 跑）

| 部分文件 | 任务 |
|---|---|
| [01-probe-contract.md](01-probe-contract.md) | S1 Windows/WSL 探针脚本 · S2 工程更名+contract.ts |
| [02-log-settings-wsl.md](02-log-settings-wsl.md) | S3 main 日志/本机设置 · S4 WSL 探测/部署 |
| [03-daemon-client-auth.md](03-daemon-client-auth.md) | S5 DaemonClient · S6 PKCE 登录与登记 |
| [04-bootstrap-gate.md](04-bootstrap-gate.md) | S7 main 启动序列重写+渲染层门控（枢轴任务） |
| [05-tray-home.md](05-tray-home.md) | S8 托盘/通知/时间线 · S9 首页 |
| [06-config-settings-packaging.md](06-config-settings-packaging.md) | S10 配置页 · S11 设置页+全局对话框 · S12 打包 · S13 README |

## 文件结构总览

```
scripts/
├── win-probe.ps1            # S1 · Windows 环境事实采集（无依赖）
├── win-probe-stdio.mjs      # S1 · Node spawn 行为验证（Windows 上跑）
└── build-daemon.mjs         # S12 · daemon 交叉编译进 resources/
src/
├── shared/contract.ts       # S2 · IPC/快照契约（TS 单一事实源）
├── main/
│   ├── index.ts             # S7 · 启动序列（重写）
│   ├── log.ts               # S3 · 文件日志
│   ├── settings.ts          # S3 · 本机设置（userData/settings.json）
│   ├── wsl-parse.ts         # S4 · 纯函数：解码/解析（可测）
│   ├── wsl.ts               # S4 · WSL 探测/路径转换/daemon 部署
│   ├── daemon.ts            # S5 · daemon 子进程 + JSONL 客户端
│   ├── pkce.ts              # S6 · PKCE 纯函数
│   ├── auth.ts              # S6 · loopback + 登录 + 登记
│   ├── ipc.ts               # S7 · renderer 桥（重写）
│   ├── timeline.ts          # S8 · 本地事件时间线（内存 50 条）
│   ├── tray.ts              # S8 · 托盘三态（重写）
│   └── notify.ts            # S8 · 系统通知（重写）
├── preload/index.ts         # S7 · window.leycode v2（重写）
└── renderer/src/
    ├── store/app-store.tsx  # S7 · 状态容器（重写）
    ├── store/derive.ts      # S7 · 纯派生函数（可测）
    ├── pages/gate.tsx       # S7 · 引导/登录/选组
    ├── pages/home.tsx       # S9 · 首页（重写）
    ├── pages/home-selectors.ts # S9 · 状态徽章派生（可测）
    ├── pages/config.tsx     # S10 · 配置集与文件夹映射
    ├── pages/config-wizard.tsx # S10 · 启用向导
    ├── pages/config-logic.ts   # S10 · 向导校验纯函数（可测）
    └── pages/settings.tsx   # S11 · 设置（重写）
删除（S7）：src/main/state.ts、src/shared/{types,seed,selectors}.ts、
           src/renderer/src/{data/*, store/client-store.tsx, pages/config-define.tsx}
```

