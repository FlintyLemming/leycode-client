# Leycode Companion 客户端 Mock · 设计文档

> 日期：2026-06-26 · 项目代号：Leycode Companion（开发者本机伴侣）· 定位：**纯演示 mock**
>
> 一句话：开发者本机视角的桌面伴侣 mock——顶部三 tab（首页 / 配置定义 / 设置）+ 系统托盘 + 公告 Toast，验证交互，数据自带内存 mock，与中台 mock (`leycode-hub`) 零耦合。

## 1. 背景与定位

中台 mock `leycode-hub` 已用 React 18 + Vite + TS + Tailwind + shadcn 风格组件（Geist Light 主题）做完「管理员视角」的全套页面，数据全在内存 `seed.ts`。

本设计是在此基础上做**客户端视角**的 mock：研发本机那个常驻伴侣 App 的形态——配置下发状态、活跃公告、模型可用状态的被动可见，以及「临时改一下本机配置」的能力。

**定位决策（已与用户确认）**：
- 纯演示 / 验证交互，正式开发时可能换技术栈重写。
- 技术栈：**Electron**（用户在 Electron 与 Qt 间纠结后选定）。
- 数据来源：**客户端自带内存 mock**，与中台 mock 完全解耦。
- 形态：**托盘 + 主窗口**，连托盘图标、右键菜单、critical 公告 Toast 一起 mock。
- 「配置定义」页临时修改：**表单式编辑**关键字段 + 「临时应用」，仅本机临时生效，不回写中台。

## 2. 整体架构

### 2.1 技术栈

| 层 | 选型 | 说明 |
|---|---|---|
| 桌面框架 | Electron | 用户选定 |
| 构建 | electron-vite | 统一 main / preload / renderer 三构建 |
| renderer | Vite + React 18 + TypeScript（严格模式） | 与中台同栈，便于复用 |
| 样式 | Tailwind CSS | 与中台一致 |
| UI 组件 | shadcn 风格基件（Radix 基座） | **从中台拷一份**，保证视觉一致 |
| 设计 token | Geist Light | **从中台 `index.css` 拷一份** |
| 图标 | lucide-react | 与中台同 |
| 托盘 / 通知 | Electron 原生 `Tray` + `Menu` + `Notification` | 无需第三方 |
| IPC | contextBridge 隔离 | `contextIsolation: true` + `nodeIntegration: false` |

### 2.2 工程结构

独立工程，位于 `/Users/flintylemming/Projects/leycode-client`，与 `leycode-hub` 互不依赖。

```
leycode-client/
├── package.json
├── electron.vite.config.ts
├── tailwind.config.js
├── postcss.config.js
├── tsconfig.json
├── tsconfig.node.json            # main/preload
├── tsconfig.web.json             # renderer
├── src/
│   ├── main/                     # Electron 主进程
│   │   ├── index.ts              # 创建窗口 + 托盘 + 单例锁
│   │   ├── tray.ts               # 托盘图标 + 右键菜单
│   │   ├── state.ts              # 内存 mock 状态 + 派生逻辑
│   │   └── ipc.ts                # IPC handlers
│   ├── preload/
│   │   └── index.ts              # contextBridge 暴露受控 API
│   └── renderer/
│       ├── index.html
│       └── src/
│           ├── App.tsx           # 顶部 tab 路由
│           ├── main.tsx
│           ├── index.css         # Geist Light token（从中台拷）
│           ├── components/
│           │   ├── ui/           # shadcn 基件（拷一份）
│           │   └── layout/       # 顶栏 + tab 切换条
│           ├── data/             # types + seed + selectors
│           ├── lib/              # cn / 时间格式化
│           └── pages/            # home / config-define / settings
└── resources/
    ├── icon.png                  # 应用图标
    └── tray-icon.png             # 托盘图标
```

### 2.3 窗口与进程行为

- 主窗口：约 960×640，可调整，最小尺寸约束。
- **关闭窗口默认最小化到托盘**（保留进程，模拟「常驻」）；可在「设置」里改为「退出」。
- 单例：用 `app.requestSingleInstanceLock()`，再次启动聚焦已有窗口。
- 托盘菜单：显示主窗口 · 立即同步配置 ·（分隔）· 关于 · 退出。退出仅从托盘菜单触发。
- 主进程持有内存 mock 状态（`state.ts`），renderer 经 IPC 读写。

## 3. 三个 Tab 的功能设计

### 3.1 首页（Home）

研发本机视角的状态总览，三块内容：

**① 配置下发状态卡片**
- 当前应用 revision / checksum / 上次同步时间。
- 与中台最新 revision 的关系标签：已对齐 · 落后 N 版 · 漂移（本机 checksum 与该 revision 期望不符）。
- 「立即同步」按钮：点击后 revision 假装跳到最新、状态变「已对齐」、追加一条 `apply` 同步事件。
- 近 24h 同步事件时间线（poll / apply / rollback / error 几条），每条带时间与结果。

**② 当前活跃公告**
- 从中台 announcement 挑出未过期且匹配本设备的条目。
- 按 level 分色条（critical 红 / warn 橙 / info 蓝），critical 置顶。
- 点开看正文（mock 用纯文本即可，不接 markdown 渲染器以减负）。
- 提供「模拟收到 critical 公告」的开发按钮，触发系统通知 + 托盘红点，方便演示。

**③ 模型可用状态**
- 本机当前生效的别名 → 上游模型映射（`llm-prime → glm-5.1`、`llm-lite → glm-4.7-flash`、`llm-omni → qwen3.5-9b`）。
- 每个模型一个健康点（online / degraded / offline）+ 简述。
- 点某条可看端点 URL（Anthropic 兼容 `https://api.leycode.com` / OpenAI 兼容 `…/v1`）。

### 3.2 配置定义（Config Define）

查看现有配置 + 临时修改。

- 顶部：当前生效 Profile 概览（revision、status、所属分组、checksum、发布时间）。
- 分组卡片只读概览：env 注入、模型别名与默认、systemPromptAppend、policy（disallowedTools / permissionDeny）、三个 Agent 的物化目标（claude managed-settings / codex TOML / paseo providers）。
- **「临时修改」按钮** → 编辑态，表单式编辑关键字段：
  - 模型别名映射（alias / upstreamModel / tier，3 行可改）
  - `ANTHROPIC_MODEL` / `ANTHROPIC_SMALL_FAST_MODEL` 默认值
  - `systemPromptAppend`（textarea）
  - 开关：`disableNonessentialTraffic`、policy 的 disallowedTools 勾选（如 WebSearch）
  - 「临时应用」→ 写入本地 mock，临时 revision +1，首页配置状态刷新。
  - 「恢复到中台版本」→ 回滚临时覆盖。
- **语义**：仅本机临时生效，不回写中台（mock 阶段本就写不回去）；临时覆盖仅在内存，重启重置为 seed。

### 3.3 设置（Settings）

软件本身的设置 + info。

- **本机设置表单**：
  - 开机自启开关
  - 托盘常驻开关
  - 关闭窗口行为（最小化到托盘 / 退出）
  - 同步周期（秒，数字输入）
  - 通知级别（全部 / 仅 warn+critical / 静默）
  - 「保存」按钮写本地 mock 状态
- **关于（Info）**：应用名 Leycode Companion、版本、Electron / Chromium / Node 版本、设备 ID、所属分组、`conduitd` mock 状态（running · revision）、网关端点。纯展示。

## 4. 数据模型（客户端自带 mock）

新建 `src/renderer/src/data/`，类型对齐中台 `types.ts` 子集（复用 `DistributionProfile` / `Announcement` / `AliasMapping` 概念），聚焦本机视角。

```ts
type OS = 'macos' | 'linux' | 'windows';
type AgentKind = 'claude' | 'codex' | 'paseo';
type AnnouncementLevel = 'info' | 'warn' | 'critical';
type Tier = 'prime' | 'lite' | 'omni';

interface ClientDevice {
  deviceId: string;
  hostname: string;
  os: OS;
  userIdentifier: string;
  groupId: number;
}

interface DaemonState {
  status: 'running' | 'stopped';
  lastSyncAt: string;
  appliedRevision: number;
  latestRemoteRevision: number;
  lastError: string | null;
}

// ProfileEditable = 可被「临时修改」改动的字段子集
interface ProfileEditable {
  models: {
    aliases: AliasMapping[];
    defaults: { ANTHROPIC_MODEL: string; ANTHROPIC_SMALL_FAST_MODEL: string };
  };
  systemPromptAppend: string;
  disableNonessentialTraffic: boolean;
  policy: { disallowedTools: string[]; permissionDeny: string[] };
}

interface ModelHealth {
  alias: string;
  upstreamModel: string;
  status: 'online' | 'degraded' | 'offline';
  note?: string;
}

type SyncAction = 'poll' | 'apply' | 'rollback' | 'error';
interface SyncEvent {
  id: number;
  action: SyncAction;
  result: 'ok' | 'fail' | 'changed' | 'noop' | 'not-modified';
  detail: string;
  createdAt: string;
}

type NotifyLevel = 'all' | 'warn-critical' | 'silent';
interface ClientSettings {
  autostart: boolean;
  trayResident: boolean;
  closeBehavior: 'minimize-to-tray' | 'quit';
  syncIntervalSec: number;
  notifyLevel: NotifyLevel;
}

interface ClientState {
  device: ClientDevice;
  daemon: DaemonState;
  activeProfile: DistributionProfile;          // 当前生效（来自中台概念，拷精简版进 seed）
  tempOverrides: Partial<ProfileEditable> | null; // 临时修改产生的本地覆盖，null=无
  announcements: Announcement[];               // 未过期且匹配本设备
  modelHealth: ModelHealth[];
  syncEvents: SyncEvent[];                     // 近期事件，首页时间线用
  settings: ClientSettings;
}
```

- `seed.ts`：一份能讲完整故事的初始状态——略落后中台 1 版（演示「落后」）、1 条 critical 公告、1 个 degraded 模型、几条同步事件（含 1 条 rollback 演示失败态）。
- `selectors.ts`：派生 `alignment`（`aligned` / `behind:N` / `drift`）、`effectiveProfile`（base ∪ tempOverrides 合并）、`tempDiff`（临时覆盖与 base 的差异，供「恢复到中台版本」前预览）。
- 状态管理：轻量内存 store（`useReducer` 起步，不上 Redux）。主进程持有一份权威状态，renderer 镜像一份经 IPC 同步。action 有 `syncNow` / `applyTempOverrides` / `revertTempOverrides` / `saveSettings` / `injectCriticalAnnouncement`（开发演示用）。

## 5. 托盘 / 通知 / IPC 交互

### 5.1 托盘

- 常驻图标，随状态变色：normal（绿点）· 有未读 critical（红点）· 漂移（橙点）。用多份图标资源或运行时叠点实现（mock 阶段用预设多张图即可）。
- 右键菜单：显示主窗口 · 立即同步配置 ·（分隔）· 关于 · 退出。
- 左键单击 = 显示并聚焦主窗口。

### 5.2 通知（Toast）

- main 进程在「新增 critical 公告」或「同步失败」时调 `Notification` 弹系统通知。
- 点击通知 → 聚焦主窗口并切到首页公告区。
- 演示入口：首页「模拟收到 critical 公告」按钮，注入一条 critical 公告并触发通知 + 托盘红点。
- 通知级别受「设置 · notifyLevel」约束（silent 时不弹，warn-critical 时仅 warn/critical 弹）。

### 5.3 IPC（contextBridge 隔离）

renderer 经 `window.leycode` 调用，方法仅限：

| 方法 | 方向 | 说明 |
|---|---|---|
| `getInitialState()` | renderer→main | 启动时拉一次完整状态 |
| `syncNow()` | renderer→main | 立即同步，更新 revision 与事件 |
| `applyTempOverrides(diff)` | renderer→main | 临时应用，tempRevision +1 |
| `revertTempOverrides()` | renderer→main | 回滚临时覆盖 |
| `saveSettings(s)` | renderer→main | 保存本机设置 |
| `injectCriticalAnnouncement()` | renderer→main | 开发演示：注入 critical 公告 |
| `onAnnouncement(cb)` | main→renderer | 推新增公告 |
| `onSyncEvent(cb)` | main→renderer | 推同步事件 |

所有 action 返回 `{ ok: boolean, data?, error? }`。mock 阶段全部在 main 内存状态上操作，不联网。

## 6. 错误处理、边界与测试

### 6.1 错误处理

- IPC action 统一 `{ ok, data?, error? }`；renderer try/catch + toast 提示。
- 同步「失败」也记一条 `error` 同步事件，首页时间线可见，演示回滚 / 失败态。
- 托盘 / 通知 API 在不支持的平台（如某些 Linux 无托盘）graceful 降级，不阻断启动。

### 6.2 边界

- 关闭主窗口 → 默认最小化到托盘；「设置」可改为退出。
- 单例锁：重复启动聚焦已有窗口。
- `DaemonState.status` 的 `'stopped'` 仅用于演示「守护进程未运行」告警态（如托盘橙点 + 首页提示「conduitd 未运行」），mock 启动时默认 `'running'`；可通过「模拟」入口切换以演示降级态。
- 临时覆盖不持久化：重启重置为 seed（mock 阶段可接受，文档与 UI 均注明「临时」）。
- 本机设置在 mock 阶段同样仅内存，重启重置（文档注明，正式版再落盘）。

### 6.3 测试与验收

- mock 阶段以「能跑起来 + 交互自洽」为验收，不强制单测。
- renderer 的 selectors 加少量 vitest 用例：`alignment` 判定、`effectiveProfile` 合并、`tempDiff` 派生。
- 主进程逻辑轻量，靠手测。
- 验收脚本：`npm install` → `npm run dev` 起得来；三 tab 切换正常；托盘图标 + 右键菜单 + 左键聚焦；「模拟 critical 公告」能弹系统通知 + 托盘红点 + 首页置顶；临时修改 / 回滚 / 立即同步 / 保存设置全链路跑通。

## 7. 不在本 mock 范围内（YAGNI）

明确不做，避免演示阶段过度工程：

- 真实 HTTP 长轮询 / 真实文件物化（managed-settings.json / config.toml / config.json）。
- 配置回写中台、真实凭证 / 密钥处理。
- 自动更新 / 签名打包 / notarization（mock 不发版）。
- 多设备 / 多分组切换（mock 固定一台本机）。
- i18n（mock 中文即可）。
- markdown 渲染器（公告正文用纯文本）。
- 持久化（状态全内存，重启重置）。
