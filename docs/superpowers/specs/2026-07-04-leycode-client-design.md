# Leycode Client 正式客户端 · 设计文档（设备接入 · Windows + WSL）

| | |
|---|---|
| **文档类型** | 客户端设计（对应中台块四 · 设备接入） |
| **日期** | 2026-07-04 |
| **状态** | 草案 · 待评审 |
| **关联** | 中台 `leycode-hub/docs/design/2026-06-30-leycode-devices-design.md`（块四 spec）、`2026-06-30-leycode-decomposition-index-design.md`（索引）、`docs/IMPLEMENTATION-STATUS.md`（台账）、本仓库 mock 分支（`feat/leycode-companion-mock`，UI 风格参照） |
| **前置依赖** | 中台块一（账号/OAuth/RBAC，已实装）、块二（Profile 容器/发布快照/checksum，已实装）、块四服务端端点（未实装，与本客户端同期开发） |

> 本文是 Leycode 桌面客户端**正式版**的设计。它把块四 spec 的端侧部分落成可实现的客户端设计，并记录本轮拍板对块四 spec 的**协议修订**（多配置集绑定，见 §五）。mock 分支只作 UI 风格参照，代码按需搬用、不承诺兼容。
>
> 术语对照：块四 spec 中的「组容器（`kind=group` Profile）」在本文与客户端 UI 中称**配置集**；配置集内登记的「项目」（`agent_profile_projects` 行，slug 标识）仍称**项目**。基础容器（`kind=base`）称**基础配置**。

---

## 一、背景与定位

- 中台 `leycode-hub` 块一（账号）与块二（Profile）已实装上线，块四（设备接入）即将开工。客户端此前只有交互 mock（本仓库 mock 分支：Electron 三 tab + 托盘，内存数据）。
- 本设计定义正式客户端：**Windows 桌面托盘 + 主窗口应用**，把中台下发的 Claude Code 配置落到 **WSL 侧**文件系统（Claude Code 运行在 WSL 中）。
- 客户端与中台的协议以块四 spec 为基准，本文 §五 的修订清单是唯一偏离点，需在中台块四实装时一并采纳并回填 spec。

## 二、核心决定

| # | 决定 | 结论 |
|---|---|---|
| **D1** | 平台范围 | **仅 Windows + WSL 安装的 Claude Code**。不做 macOS / 纯 Linux / 无 WSL 的纯 Windows；多 WSL 发行版不做（只用默认发行版，`wsl_distro` 仅元数据）。 |
| **D2** | 形态 | **窗口 UI + 托盘，无 Windows 服务**。daemon 由托盘拉起、托盘退出即停止工作；开机自启只是拉起托盘（可关）。 |
| **D3** | 架构 | **Electron（Windows 壳）+ Go daemon（WSL 内单二进制 ELF）**。Electron 沿 mock 工程演进（electron-vite + React 18 + TS + Tailwind + Geist token + shadcn 风格基件）；daemon 持有设备令牌、长轮询、落盘，权限位 / 原子写 / realpath 校验全在 Linux 原生完成。 |
| **D4** | IPC | tray 以 `wsl.exe --exec` 把 daemon 作为**子进程**拉起，**stdin/stdout JSON-lines** 通信（不用块四示意的 Unix socket——spec 将传输方式标为选型细节）。生命周期天然绑定：托盘退出 → stdin EOF → daemon 优雅退出。 |
| **D5** | Profile 模型（块四修订） | **设备可同时启用本组多个配置集**（块四原为单绑定，修订见 §五）。每个已启用配置集内，**每个启用项目必须映射 ≥1 个本地文件夹、且可映射多个**（同一项目配置物化到多个 repo）。文件夹映射只存端侧，中台不感知。 |
| **D6** | 本期功能范围 | **块四对应功能 + 公告占位**：登录 / 选组 / 登记、配置集启用与文件夹映射、同步开关、长轮询与 apply、状态展示。公告只留 UI 空态占位与通知链路设计，协议对接等块五；模型可用状态、本机临时覆盖（mock 功能）不做。 |
| **D7** | UI 结构 | 沿 mock 三 tab 演进：**首页（状态）/ 配置（配置集与文件夹映射）/ 设置**；托盘图标三态 + 右键菜单；简体中文。 |

## 三、范围

### 3.1 In scope

- 首次运行引导：WSL 检测 → daemon 部署 → 浏览器回环 + PKCE 登录 → 选组 → 设备登记。
- 配置集管理：列本组已发布配置集、启用向导（强制选文件夹）、项目 × 文件夹映射维护、停用。
- 配置同步：长轮询（`intent=check/apply`、`force`、复合 ETag）、同步开关、手动「立即应用」、首次落盘确认。
- apply 流水：备份 → 占位符替换（仅 base）→ 原子写入 → 权限位 → manifest 差集清理 → 回执（含多文件夹语义，§七）。
- 状态可见：托盘三态、系统通知、首页状态卡与本地事件时间线。
- 分发审计事件上报（`poll`/`apply`/`restore`/`error`，沿块四 §6.5）。
- 打包：electron-builder Windows x64，附带 daemon ELF。

### 3.2 Out of scope（本期不做）

- 公告协议对接（`GET /api/device/announcements`，块五）——仅 UI 占位。**（实装注记 2026-07-07：块五 5a 就绪后已接入，见 `2026-07-07-leycode-announcements-client-design.md`）**
- 模型可用状态、本机临时覆盖配置（mock 演示功能）。
- 配置漂移检测、版本回滚、凭证吊销（块四阶段约束）。
- 多 WSL 发行版、多设备切换、自动更新、i18n。
- Windows 服务 / 后台常驻（托盘退出即停）。
- 多工具（codex / pi）——`tool` 恒为 `claude`。

---

## 四、进程拓扑与生命周期

```
┌─ Windows ───────────────────────────────┐   ┌─ WSL 默认发行版 ─────────────────┐
│ Electron main（单例锁）                   │   │ leycode-daemon（Go 静态 ELF）     │
│  ─ 托盘图标/菜单、系统通知                  │   │  ~/.leycode/bin/leycode-daemon   │
│  ─ 浏览器回环 + PKCE 登录（loopback）      │   │  ─ 持有 device_token             │
│  ─ spawn wsl.exe --exec daemon --stdio   │◀─▶│  ─ 长轮询 GET /api/device/config │
│  ─ contextBridge ↕ renderer              │   │  ─ apply → ~/.claude、各项目目录  │
│ renderer（React，三 tab）                 │   │  ─ state.json（0600）            │
└──────────────────────────────────────────┘   └──────────────────────────────────┘
```

### 4.1 启动序列（main）

1. 单例锁（重复启动聚焦已有窗口，沿 mock）。
2. WSL 探测：`wsl.exe -l -v` 确认 WSL 存在且有默认发行版；`wsl.exe --exec /bin/sh -c 'printf %s "$HOME"'` 取 WSL 用户 home 绝对路径。失败 → 主窗口引导页（安装 WSL 提示 + 重试），不进入登录流程。
3. daemon 部署 / 升级：比对打包内 ELF 版本与 `~/.leycode/bin/leycode-daemon --version`；需要时经 `wsl.exe -e sh -c 'mkdir -p ~/.leycode/bin && install -m 0755 <ELF 的 /mnt/c/... 路径> ~/.leycode/bin/leycode-daemon'` 部署。
4. spawn `wsl.exe --exec /home/<user>/.leycode/bin/leycode-daemon --stdio` 子进程，建立 JSON-lines 通道；`status` 询问 daemon 状态。
5. daemon 已有 `device_token`（state.json）→ 直接进入已登录态并开始长轮询；否则主窗口显示登录页。

### 4.2 生命周期规则

- **托盘退出 → daemon 停**：main 退出前关 stdin；daemon 读到 EOF 优雅退出（停轮询、flush state）。3 秒未退兜底 `wsl.exe --exec pkill`。
- **daemon 意外退出**：main 监听子进程 exit，指数退避重拉（1s/2s/4s…上限 60s，连续 5 次失败转错误态）；托盘转错误态、首页横幅提示。
- **关窗行为**：默认最小化到托盘（可在设置改为退出，沿 mock）。
- **开机自启**：`app.setLoginItemSettings`，仅拉起托盘（含 daemon），设置页可关。

### 4.3 令牌隔离（沿块四 §4.3/§7.3）

- `device_token` 只存 daemon 侧 `~/.leycode/state.json`（0600），Windows 侧永不落盘。
- 登录期 `session_token` 只在 Electron main 内存（≤5 min，用完即弃）；`register` 响应中的 `device_token` 经 stdio `adopt_device` 命令交给 daemon 落盘，main 侧即弃。
- 登记后一切服务端调用（列配置集 / 绑定 / 切组 / 同步开关）经 daemon 以 `device_token` 代理；登记前的 `GET /api/device/me/groups`、`POST /api/device/register` 由 main 以 `session_token` 直调（此时 daemon 无令牌）。
- `newapi_token`（上游 Key）只在 daemon 替换占位符期间驻留内存，不过 IPC、不落 state、tray 全程不可见。

---

## 五、对块四 spec 的修订清单（多配置集绑定）

> 本轮拍板：**设备可同时启用多个配置集**（原 spec 为每设备每工具至多一条绑定）。以下修订须在中台块四实装时采纳，并回填块四 spec 与台账。未列出者一律按块四 spec 原文执行。

| # | 位置 | 修订 |
|---|---|---|
| 1 | `agent_device_bindings`（块四 §3.2） | 唯一约束 `unique(device_id, tool)` → **`unique(device_id, tool, profile_id)`**；一行 = 一个已启用配置集。行上 `applied_revision_id` / `applied_checksum` 语义不变（该配置集在本设备的已落盘快照）。 |
| 2 | `PUT /api/device/binding`（块四 §5.1/§5.2） | 语义从「建立/切换覆盖」改为「**新增或保持**一个绑定」（幂等，重复提交同 `profile_id` 无事发生）；`DELETE /api/device/binding?tool=&profile_id=` 按 `profile_id` **停用单个**配置集。原「切换 = 覆盖 + 清空 applied」语义废除（多绑定下无「切换」，只有增删）。 |
| 3 | `GET /api/device/config`（块四 §6.1） | 响应 `group` 单区 → **`groups[]` 数组**（每元素 `{ profile_id, revision_id, checksum, files, projects }`）；无绑定 → `groups: []`（非错误）。复合 ETag 格式 → `base:<ck>|g<profile_id>:<ck>|…`，**按 `profile_id` 升序**保证稳定。长轮询挂起条件相应变为「base 或任一已绑定配置集的 checksum 变化」。 |
| 4 | `POST /api/device/apply/ack`（块四 §6.3） | group 区回执**必须带 `profile_id`**，逐配置集回执；服务端按 `(device_id, tool, profile_id)` 定位绑定行更新 applied 列。base 区回执不变。 |
| 5 | 审计事件（块四 §6.5） | 无结构变化（事件本就带 `region` + `profile_id`）；一次 200 同时下发 base + N 个 group 区时按变化区各写一条（原语义自然推广）。 |
| 6 | 中台设备页（块四 §9.1） | 「绑定的组容器名」列显示**多个**配置集名（徽章列表）；「已应用 · 组」按绑定行逐行展示 checksum 摘要。 |
| 7 | 切组 / 删容器级联（块四 §5.3/§3.2） | 语义不变，自然推广：切组清空**全部**绑定行；中台删除某配置集级联删除**对应那一行**绑定，其余绑定不受影响，设备下一轮长轮询该配置集从 `groups[]` 消失。 |

**不修订**（明确沿用）：文件夹映射只存端侧（服务端无文件夹概念）；`sync_enabled` 仍是设备级单开关（不做 per-配置集开关）；令牌 / 登录 / 选组 / 成员门控 / `intent`/`force` 语义 / checksum 对账 / 审计事件字段全部按块四原文。

---

## 六、配置模型与文件夹映射

### 6.1 三层结构（客户端视角）

```
基础配置（恒生效，登记即拉取）────────────→ ~/.claude/（home，含 auth env，唯一含密钥文件 0600）
配置集 A（已启用）
  ├─ 项目 pay-svc ──→ /home/u/repo/pay-svc/.claude/、/home/u/work/pay-v2/.claude/（≥1 个，可多个）
  └─ 项目 web ─────→ /home/u/repo/web/.claude/
配置集 B（已启用）
  └─ 项目 infra ───→ /home/u/repo/infra/.claude/
配置集 C（本组已发布但未启用）──────────── 不下发
```

### 6.2 映射规则

- **粒度**：文件夹映射挂在（配置集 × 项目）上。启用配置集时，其内**每个 `enabled=true` 项目必须选 ≥1 个文件夹**，可多选；**单项目配置集在 UI 上折叠**为「配置集直接选文件夹」（预计是常态）。
- **强制时机**：启用向导内强制——所有启用项目都选够 ≥1 个文件夹才允许提交（提交顺序见 §8.3）。
- **后续新增项目**：管理员发布新版本给配置集**新增**项目时，端侧出现未映射项目 → 该项目转 **pending**（跳过下发、该配置集回执 `partial` + `pending_scopes`，沿块四 §6.4 机制）；托盘红点 + 系统通知提醒补选，不阻塞其他项目与其他配置集。补选完成即触发补落（`apply_now`，`intent=apply&force=1`）。
- **文件夹要求**：必须是 WSL 侧路径（`/home/...` 或 `/mnt/c/...`）；UI 目录选择器给出的 Windows 路径由 main 转换为 WSL 路径后下发 daemon。**一个文件夹全局至多归属一个（配置集 × 项目）映射**——同集内与跨配置集的重复一律拒绝（两棵树都写 `.claude/`，且每文件夹只有一份 `leycode-manifest.json`，重复归属会互相踩踏）；UI 即时拒绝，daemon 写 state 时兜底校验。
- **移除映射 / 停用配置集不清理已落盘文件**（沿块四「解绑不清理」取舍）：旧 `.claude` 内容继续被 Claude Code 加载，直到被新 apply 覆盖清理或用户手动删除。UI 在移除/停用确认框中明示这一点。
- **项目某文件夹被用户删除 / 不可写**：apply 该文件夹失败 → 该配置集区 `fail`（§7.3）；「配置」页该文件夹行标红，引导重选或移除。

---

## 七、同步与 apply 数据流

### 7.1 长轮询（沿块四 §6.1，仅 groups[] 形态变化）

- daemon 单循环长轮询 `GET /api/device/config?tool=claude&if_none_match=<etag>&wait=<s>&intent=<check|apply>&force=<0|1>`。
- `sync_enabled=true` → `intent=apply`（响应 base 区含 `newapi_token`），200 直接进 apply；`false` → `intent=check`（不取 token），200 只推 `config_available` 事件给 tray、不落盘。
- **check→apply 转换一律 `force=1`**（首次确认、手动立即应用、开关 false→true 补落、补落 pending 项目），绕过 304 取全量 + token。
- 304 → 下一轮；200 全等静默（所有区 checksum 均等于 `last_apply`）→ 只更新 `last_seen_etag`，不 apply、不回执、不记事件。
- `base_pending=true` → 不写 home、事件告知 tray「组织基础配置未就绪」；groups 区照常。
- 401/403（成员门控）→ 停轮询、`auth_invalid` 事件 → tray 弹重新登录。
- 长轮询参数经 `GET /api/device/settings`（块五接缝）；未取到按默认 `wait=25s`、`etag_enabled=true`、`failure_rollback=true`。

### 7.2 首次落盘确认

- 设备登记后 daemon 首次收到 200，**先经用户确认**「应用初始配置？」再落盘（此前恒用 `intent=check`）；确认后 `initial_apply_confirmed=true` 落 state，转入稳态开关语义。避免「刚登记就静默改本地文件」。

### 7.3 apply 流水（沿块四 §6.3/§6.4，扩展多文件夹）

- **apply 单元 = 区 × scope × 文件夹**：base 区恒一个 scope（home）一个目标；每个 group 区（配置集）对每个启用项目 × 每个映射文件夹各跑一遍块四流水：备份 `.bak`（单层）→ 占位符替换（**仅 base 的 `~/.claude/settings.json`**，group 区文件不含 token）→ 临时文件 + fsync + 原子 rename → 权限位（含 token 文件 0600、可执行 0700、其余 0644）→ **每个文件夹独立** `leycode-manifest.json` 差集清理（`skills/`、`rules/leycode/` 整目录替换；其余按 manifest 差集删除；用户自建文件永不触碰）。
- **写盘前后双段校验**、**路径 allowlist + realpath 双侧校验**、`.bak` / `leycode-manifest.json` 文件名拒收：全部沿块四原文。
- **回执聚合（每配置集一条）**：
  - 区内全部「启用项目 × 映射文件夹」成功且有变化 → `changed`；全部内容等同 → `noop`。二者推进该绑定 `applied_revision_id`/`applied_checksum`。
  - 存在未映射（pending）项目、其余全部成功 → `partial`（附 `pending_scopes`），不推进。
  - 任一文件夹任一文件失败 → 该区 `fail`，不推进；失败文件夹按 `failure_rollback` 决定是否 `.bak` 还原（还原产 `restore` 事件）；**已成功的文件夹保留**（apply 幂等，下轮长轮询整区自然重试，重写无害）。
  - base 区规则同块四（单 scope，无 partial）。
- **不自动重试**：失败等下一轮长轮询；手动「立即应用」可随时触发。

### 7.4 审计事件

沿块四 §6.5 四类事件：`poll` 由**服务端**在长轮询返回 200 变更时落库（ETag off 时不落，块四 §6.5）；`apply` 随 `POST /api/device/apply/ack` 由服务端落库；`restore` / `error` 由 daemon 经 `POST /api/device/audit` 上报——均带 `region` + `profile_id`。本期客户端不展示服务端审计，本地仅保留**内存态**近 50 条事件供首页时间线（不持久化）。

---

## 八、端侧状态与 IPC 协议

### 8.1 daemon 状态文件 `~/.leycode/state.json`（0600）

```jsonc
{
  "device_id": "dev-a1b2c3d4e5f6",
  "device_token": "ldk_…",                    // 永久令牌，明文（唯一落盘凭据）
  "group": { "id": 3, "name": "后端团队" },     // 展示缓存，真值在服务端
  "sync_enabled": true,                        // 服务端真值的本地副本
  "initial_apply_confirmed": true,             // §7.2 首次落盘确认
  "bindings": [ { "profile_id": 11, "tool": "claude" } ],   // 已启用配置集（副本）
  "project_paths": {                           // 文件夹映射（端侧唯一事实源）
    "11:pay-svc": ["/home/u/repo/pay-svc", "/home/u/work/pay-v2"],
    "11:web":     ["/home/u/repo/web"]
  },                                           // key = <profile_id>:<slug>；值为路径数组（≥1）
  "last_apply": {
    "base":   { "revision_id": 42, "checksum": "…" },
    "groups": { "11": { "revision_id": 57, "checksum": "…" } }   // 按 profile_id 索引
  },
  "pending_scopes": { "11": ["api"] },         // 未映射文件夹的项目（§6.2）
  "last_seen_etag": "base:…|g11:…",
  "last_poll_at": "2026-07-04T08:00:00Z"
}
```

- `project_paths` 旧绑定条目**保留不清理**（沿块四 §7.3：查找恒以当前绑定 `profile_id` 为前缀，重新启用免重选）；`last_apply.groups` 与 `pending_scopes` 在停用配置集 / 切组时**就地清除对应项**（对账锚点已失效）。
- Windows 侧（Electron userData）只存非机密：窗口/托盘行为设置、通知级别、开机自启、上次登录账号显示名缓存。

### 8.2 stdio JSON-lines 协议（main ↔ daemon）

每行一个 JSON 对象。请求 `{ id, cmd, ...args }` → 响应 `{ id, ok, data | error }`；daemon 主动事件 `{ event, ...payload }`（无 id）。

| 命令 | 方向 | 说明 |
|---|---|---|
| `status` | main→daemon | 全量状态快照（登录态、组、绑定、映射、last_apply、pending、开关、轮询时间、错误） |
| `adopt_device { device_id, device_token, group }` | main→daemon | 登记完成后交付令牌，daemon 落 state 并启动长轮询 |
| `list_profiles` | main→daemon | 代理 `GET /api/device/me/profiles?tool=claude` |
| `list_groups` / `set_group { group_id }` | main→daemon | 代理切组（伴随全部绑定清理，块四 §5.3） |
| `enable_binding { profile_id, project_paths }` | main→daemon | 启用向导提交：先写 `project_paths` → 代理 `PUT /api/device/binding` → 成功后按开关状态触发落盘或 `config_available`（§8.3） |
| `disable_binding { profile_id }` | main→daemon | 代理 `DELETE`，清 `last_apply.groups[id]`、`pending_scopes[id]`（不清 `project_paths`、不清盘） |
| `set_project_paths { profile_id, slug, paths }` | main→daemon | 增删某项目的文件夹；若该项目在 pending 或新增了文件夹 → 立即 `apply_now` 补落 |
| `set_sync { enabled }` | main→daemon | 代理 `PUT /api/device/sync`；false→true 且有未应用配置 → 立即 `force=1` 落盘（块四 §6.2） |
| `apply_now { profile_id? }` | main→daemon | 手动应用：`intent=apply&force=1` 重取并落盘（缺省全量，指定则只落该配置集） |
| `confirm_initial_apply` | main→daemon | §7.2 确认，置位并立即 `force=1` 落盘 |
| `logout` | main→daemon | 停轮询、清 state 中凭据与对账字段（保留 `project_paths`）；daemon **保持存活转空闲态**（不退出，避免退出/重拉的错误态歧义），main 显示登录页，重新登录后经 `adopt_device` 复用同一进程 |
| `state_changed { snapshot }` | daemon→main（事件） | 任何状态变化的泛用推送（renderer 据此刷新） |
| `config_available` | daemon→main（事件） | check 轮询发现新配置（sync off 或未确认时） |
| `apply_result { region, profile_id?, result, detail }` | daemon→main（事件） | apply 完成/失败（驱动通知与时间线） |
| `auth_invalid` | daemon→main（事件） | 401/403，引导重登录 |
| `base_pending` / `poll_error { message }` | daemon→main（事件） | 基础配置未就绪 / 网络类错误（含恢复通知） |

renderer 不直连 daemon：preload `contextBridge` 暴露 `window.leycode`（命令镜像 + 事件订阅），main 转发。mock 的 `window.leycode` 兜底策略沿用（非 Electron 环境优雅降级）。

### 8.3 启用配置集的提交顺序

`enable_binding` 内部：① daemon 先写 `project_paths`（本地）→ ② `PUT /api/device/binding`（服务端）→ ③ 成功：`sync_enabled=true` 且已过首次确认 → 立即 `apply_now`（`force=1`）；否则推 `config_available`。② 失败则回滚 ①（映射不留存）、错误回传 UI。顺序保证「绑定行存在则映射必已就绪」，杜绝绑定后立刻 partial。

---

## 九、UI 设计

沿 mock 的视觉语言（Geist Light token、shadcn 风格基件、lucide 图标、深浅主题按 mock 现状）与顶部三 tab 布局，简体中文。

### 9.1 首次运行 / 登录流程（主窗口内单页流转）

```
WSL 检测失败 ──→ [引导页：安装 WSL 说明 + 重试]
WSL OK ──→ 未登录 ──→ [登录页：使用浏览器登录] ──→ 系统浏览器 /cli-login（PKCE）
      └─→ 已登录（daemon 有令牌）──→ 三 tab 主界面
登录回调 ──→ 多组？ ──→ [选组页：单选 radio 列表（组名/slug/角色）]
         └─ 单组直接落定 ──→ 登记进度 ──→ 主界面 ──→（首个 200）[对话框：应用初始配置？]
零候选 ──→ [提示：尚未归属任何分组，请联系管理员]（可切账号）
```

### 9.2 首页（状态）

- **同步状态卡**：同步开关（Switch）、上次同步时间、「立即应用」按钮；基础配置行（恒生效 · 已应用 checksum 摘要 / `base_pending` 警示）；有新配置未应用时置顶提示条（sync off 时带「立即应用」）。
- **配置集状态列表**：每个已启用配置集一行——名称、应用状态徽章（已应用 / 待应用 / 部分待选文件夹 / 失败）、映射文件夹计数；点击跳「配置」tab 对应卡片。
- **公告区（占位）**：空态卡「公告功能待中台就绪」，布局与通知链路预留（块五接入时替换数据源即可）。
  > **实装注记（2026-07-07）**：中台块五 5a 就绪后已接入真实数据源，见 `2026-07-07-leycode-announcements-client-design.md`。
- **事件时间线**：本地近 50 条（apply/restore/error/poll 变更），沿 mock 时间线样式。

### 9.3 配置（配置集与文件夹映射）

- **可用配置集列表**（`list_profiles`）：卡片式——名称 / slug / 更新时间 / 启用开关（**不显版本号**，块四 §9.3）。
- **启用向导**（Dialog）：列出该配置集全部启用项目，每项目一个文件夹列表编辑器（+ 添加文件夹 → 系统目录选择器，main 转 WSL 路径）；**全部项目 ≥1 个文件夹才可点「启用」**。单项目配置集折叠为一步选文件夹。
- **已启用卡片展开**：项目 × 文件夹映射表，行内增删文件夹；pending 项目标橙 +「选择文件夹」按钮；失败文件夹标红。
- **停用**：确认框（明示「不清理已落盘文件」）。
- 基础配置：页顶一行只读状态（组织基线 · 恒生效），不做内容浏览（中台已有编辑器，YAGNI）。

### 9.4 设置

- **本机设置**：开机自启、关窗行为（最小化/退出）、通知级别（全部 / 仅重要 / 静默）——沿 mock 表单样式，存 Windows 侧。
- **账号**：当前账号 / 归属组展示、「切换归属组…」（弹选组页，确认框明示将清空全部配置集启用）、「退出登录」。
- **关于**：客户端版本、daemon 版本与运行状态、设备 ID（可复制）、WSL 发行版、中台地址。

### 9.5 托盘与通知

- **图标三态**：正常（深灰）/ 有新配置未应用或有 pending 项目（橙点）/ 错误：需重登录、apply 失败、daemon 不可用（红点）。
- **左键**：显示并聚焦主窗口。**右键菜单**：`账号@组 · 上次同步 x 分钟前`（禁用行）→ `自动同步`（勾选切换）→ `立即应用` → `显示主窗口` → `退出`。
- **系统通知**（受通知级别约束；点击聚焦主窗口并跳转对应 tab）：有新配置可用（sync off）、apply 失败、需要重新登录、新项目待选文件夹、（预留）critical 公告。

---

## 十、错误处理汇总

| 场景 | 行为 |
|---|---|
| WSL 未安装 / 无默认发行版 | 引导页 + 重试；不进登录流程 |
| daemon 拉起失败 / 崩溃 | 指数退避重拉（上限 60s，连续 5 次失败停止）；托盘红点 + 首页横幅 |
| 网络断 / 中台不可达 | daemon 退避重试长轮询；托盘悬停提示离线；**不弹系统通知**（恢复后自动继续，恢复时更新状态） |
| 401/403（移组 / 归档） | 停轮询 → `auth_invalid` → 窗口弹「需要重新登录」→ 重走浏览器登录 + 登记（服务端幂等复用设备行，块四 §4.3） |
| `base_pending` | 首页与托盘警示「组织基础配置未就绪」；groups 照常 apply |
| apply 失败 | 按 `failure_rollback` 还原或保留现场；系统通知 + 时间线；不自动重试 |
| checksum 校验不符 / 路径校验失败 | 整轮放弃或跳过该文件，记 `error` 事件（沿块四 §6.3/§6.4） |
| 映射文件夹消失 / 不可写 | 该配置集区 `fail`；配置页该行标红引导处理 |
| 配置集被中台删除 | 绑定行已级联删除，下一轮 `groups[]` 缺席 → daemon 清对账项 → 通知「配置集已被移除，本地文件保留」 |
| loopback 端口占用 | 32768-60999 随机重试 3 次，失败提示（块四 §十二） |

---

## 十一、工程结构与打包

```
leycode-client/
├── src/
│   ├── main/            # Electron 主进程
│   │   ├── index.ts     # 启动序列、单例锁、窗口
│   │   ├── tray.ts      # 托盘（沿 mock 演进）
│   │   ├── wsl.ts       # WSL 探测、路径转换、daemon 部署
│   │   ├── daemon.ts    # 子进程管理 + stdio JSONL 客户端
│   │   ├── auth.ts      # loopback + PKCE + register
│   │   ├── notify.ts    # 系统通知（沿 mock）
│   │   └── ipc.ts       # renderer 桥（命令镜像 + 事件转发）
│   ├── preload/index.ts # contextBridge → window.leycode
│   ├── renderer/…       # 三 tab 页面 + components/ui（沿 mock）
│   └── shared/types.ts  # IPC / 状态快照类型（TS 侧单一事实源）
├── daemon/              # Go module（独立可测）
│   ├── cmd/leycode-daemon/
│   └── internal/{api, poller, applier, state, stdio}
└── resources/daemon/leycode-daemon-linux-x64   # 构建产物，electron-builder extraResources
```

- daemon 交叉编译 `GOOS=linux GOARCH=amd64 CGO_ENABLED=0`，构建脚本并入 `npm run build`；electron-builder 沿 mock 配置（win x64 portable 起步，安装器后议）。
- stdio 协议消息结构在 `src/shared/types.ts`（TS）与 `daemon/internal/stdio`（Go）各自定义，以本文 §8.2 为契约；不引代码生成（命令集小，YAGNI）。

## 十二、测试策略

- **Go daemon（重点，纯 Linux 可测，CI 友好）**：
  - applier 单测（tmpdir）：备份/原子写/权限位/占位符替换/manifest 差集清理/整目录替换/路径 allowlist 与 realpath 拒收/多文件夹幂等/`failure_rollback` 两态。
  - poller + api 集成测试：假中台 httptest server——304/200/全等静默/`force`/`intent`/401/`base_pending`/回执聚合（changed/noop/partial/fail）。
  - state 读写与迁移、stdio 编解码单测。
- **Electron**：renderer 状态派生（selectors）与关键组件 vitest（沿 mock）；main 侧 wsl 路径转换、协议封包等纯函数单测。
- **手测清单**（README 维护，沿 mock 风格）：WSL 真机全流程——首装引导 / 登录选组 / 启用向导强制选文件夹 / 多文件夹落盘 / sync off「有新配置」链路 / 新增项目 pending 补选 / 401 重登 / 托盘三态。

## 十三、分期与中台依赖

| 阶段 | 内容 | 中台前置 |
|---|---|---|
| **C1 · 壳与接入**（对应中台 4a） | Electron 壳（WSL 检测/daemon 部署/登录/选组/登记）、daemon 骨架（stdio/state/代理调用）、配置集启用与文件夹映射 UI（存映射、提交绑定，不落盘） | 块四 4a 端点（含 §五修订 1-4）、`/cli-login` 扩展 |
| **C2 · 同步闭环**（对应中台 4b） | 长轮询、apply 流水、首次确认、手动应用、开关闭环、审计上报、通知与托盘态收口 | `GET /api/device/settings` 最小实现（块五接缝）、`agent_distribution_log` 迁移（审计表接缝） |

## 十四、遗留（不阻塞本设计）

- 安装器形态（portable → NSIS/MSIX）与自动更新——打包链路预留，后议。
- daemon 升级的原地替换时序（运行中自替换）——本期随托盘启动时部署，够用。
- ~~公告接入（块五就位后替换首页占位 + 通知链路）。~~ **已完成（2026-07-07）**，见 `2026-07-07-leycode-announcements-client-design.md`。
- 多 token 用户指定 Key、apiKeyHelper 动态取数——块四 §十二既有遗留，客户端无额外动作。
