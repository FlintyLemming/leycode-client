# Leycode Companion (mock)

开发者本机伴侣 App 的 **客户端视角 Mock** —— 顶部三 tab（首页 / 配置定义 / 设置）+ 系统托盘 + 公告 Toast，数据全在内存 mock，与中台 mock `leycode-hub` 零耦合。

> 定位：纯演示 / 验证交互，正式开发时可能换技术栈重写。临时覆盖与本机设置仅内存，重启重置。

## 技术栈

- Electron + electron-vite（统一 main / preload / renderer 构建）
- React 18 + TypeScript（严格模式）
- Tailwind CSS + shadcn 风格基件（Radix 基座，从中台 hub 拷一份）
- 设计 token：Vercel Geist Light（从中台 hub `index.css` 拷）
- lucide-react 图标
- Vitest（仅 selectors 单测）

## 快速开始

```bash
npm install            # Electron 二进制下载慢时可设 ELECTRON_MIRROR
npm run dev            # 启动 Electron + renderer HMR
npm run typecheck      # 类型检查（node + web）
npm test               # selectors 单测
npm run build          # 构建到 out/
```

## 三 Tab 功能

| Tab | 功能 |
|---|---|
| 首页 | 配置下发状态卡（revision/对齐/立即同步/同步事件时间线）· 活跃公告（critical 置顶 + 模拟按钮）· 模型可用状态（健康点 + 端点） |
| 配置定义 | Profile 概览 · 只读分组卡（env/prompt/policy/Agent 物化目标）· 临时修改表单（别名映射/defaults/prompt/开关/disallowedTools）· 临时应用 / 恢复到中台版本 |
| 设置 | 本机设置表单（自启/托盘常驻/关窗行为/同步周期/通知级别）· 关于（设备/conduitd/网关） |

## 托盘 / 通知

- 托盘图标随状态变色：normal 深灰 · 未读 critical 红点 · 漂移橙点。
- 右键菜单：显示主窗口 · 立即同步配置 · 关于 · 退出。
- 左键单击 = 显示并聚焦主窗口。
- 关闭主窗口默认最小化到托盘；可在「设置」改为退出。
- 单例锁：重复启动聚焦已有窗口。
- critical 公告 / 同步失败 → 系统通知（受通知级别约束）；点击通知聚焦主窗口并切到首页。

## 验收手测清单

1. `npm install` → `npm run dev` 起得来。
2. 三 tab 切换正常，各 tab 内容自洽。
3. 托盘图标出现，右键菜单 4 项，左键聚焦窗口。
4. 首页「立即同步」→ revision 跳到最新、对齐状态变绿、时间线新增 apply 事件。
5. 首页「模拟收到 critical 公告」→ 系统通知弹出 + 托盘变红点 + 首页公告置顶。
6. 点系统通知 → 窗口聚焦 + 切到首页。
7. 配置定义「临时修改」→ 改字段 → 「临时应用」→ 概览 revision +1、顶部「临时覆盖」badge、「恢复到中台版本」可回滚。
8. 设置改「关窗行为=退出」+「托盘常驻=关」→ 保存 → 关窗真正退出进程。
9. 设置改「通知级别=静默」→ 保存 → 再模拟 critical 公告不再弹系统通知。
10. `npm test` selectors 单测全绿。

## 数据来源

内存 mock，初始状态见 `src/shared/seed.ts`：略落后中台 1 版（演示「落后」）、1 条 critical 公告、1 个 degraded 模型、5 条同步事件（含 1 条 rollback fail）。

## 不在范围内（YAGNI）

真实长轮询 / 文件物化 / 回写中台 / 凭证处理 / 自动更新打包 / 多设备切换 / i18n / markdown 渲染 / 持久化。
