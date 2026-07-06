# Leycode Daemon（Go · WSL 侧）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 本计划拆分为多个部分文件，任务索引见下文。

**Goal:** 实现运行在 WSL 内的 Go 单二进制 daemon：持有设备令牌、长轮询中台、把配置原子落盘到 `~/.claude` 与各项目目录，经 stdin/stdout JSON-lines 受 Electron 壳指挥。

**Architecture:** 单进程、单外部依赖（`golang.org/x/text`，用于 checksum 排序试配）。包结构 `logging / state / canon / hubapi / stdio / applier / poller / core`，`core` 持全局互斥锁串行化一切状态变更与 apply。所有单测在 macOS/Linux 直接 `go test` 可跑（tmpdir + httptest 假中台），不依赖 WSL。

**Tech Stack:** Go 1.22+（stdlib + golang.org/x/text）、log/slog JSON 日志、net/http/httptest。

**关联文档:** 设计 `docs/superpowers/specs/2026-07-04-leycode-client-design.md`；中台契约以 `leycode-hub` 实装为准（4a 2026-07-04 / 4b 服务端 2026-07-05，本 plan 已逐端点核对 `apps/server/src/modules/devices/` 与 `packages/shared/src/{schemas,api,constants}.ts`）。

## Global Constraints

- **运行日志是一等需求**（当前无 Windows 环境可测，排障全靠日志）：daemon 写 `$LEYCODE_DIR/logs/daemon-YYYY-MM-DD.log`（JSON lines，slog），保留 14 天；每个 HTTP 调用、每次 apply 的每个文件动作、每次状态迁移都必须落日志。
- **令牌脱敏**：`device_token` / `newapiToken` 的值在任何日志、错误消息、审计 detail 中禁止出现；只允许记录长度或前缀 4 字符。config 响应体整体禁止入日志。
- **hub wire 命名 camelCase**：query `ifNoneMatch`、字段 `newapiToken` / `basePending` / `baseDisabled` / `profileId` / `revisionId`；错误响应体 `{ "error": "<CODE>", "message": "<中文>" }`。
- **stdio IPC**：请求 `{id, cmd, ...args}`（args 键 camelCase、cmd 值 snake_case）、响应 `{id, ok, data|error}`、事件 `{event, ...payload}`；每行一个 JSON 对象，UTF-8，`\n` 结尾。
- **state.json**：键 snake_case，文件 0600，目录 0700，原子写（temp+rename）。目录 = `$LEYCODE_DIR`（env，默认 `$HOME/.leycode`；测试注入 tmpdir）。
- **home 落盘根** = `$LEYCODE_HOME_DIR`（env，默认 `$HOME`；测试注入 tmpdir）。
- 交叉编译目标 `GOOS=linux GOARCH=amd64 CGO_ENABLED=0`；版本经 `-ldflags "-X main.version=…"` 注入。
- 工具恒 `claude`；不显示 revision 版本号语义（revisionId 仅内部指针，可为 null）。
- TDD：每个任务先写失败测试再实现；`go test ./...` 每任务通过后才 commit。
- commit 信息中文、前缀 `feat(daemon):` / `test(daemon):` / `chore(daemon):`，在仓库 `main` 分支（或执行技能创建的 worktree）提交。

## 对设计文档（spec §五/§八）的已知偏离（实现以本 plan 为准）

1. **绑定端点是 `POST /api/device/binding`**（hub 修订 #2），非设计 §8.2 写的 `PUT`；删除为 `DELETE /api/device/binding?tool=claude&profileId=N`，均幂等，响应都是 `{ bindings: DeviceBindingDto[] }`。
2. **启用向导三段式**：hub 的 `GET /api/device/me/profiles` 不含项目清单，绑定前拿不到项目列表。故 `enable_binding` 拆为 `enable_binding`（绑定 + 强制拉一次 config 取项目清单）→ `commit_binding_paths`（提交文件夹映射）→ `cancel_binding`（向导取消时回滚绑定）。绑定至提交之间 daemon 置内存标记 `mappingInProgress`，poller 跳过该配置集的 apply（防中途 partial 噪音）；进程崩溃后标记消失、退化为 partial 路径（安全）。*遗留：建议 hub 未来给 me/profiles 加 projects 字段，回填后可恢复 spec §8.3 原顺序。*
3. **checksum 复算用「三候选排序试配」**：hub 发布时用 JS `localeCompare`（ICU 排序）对 files/projects 排序后取 canonical JSON 的 sha256。Go 侧依次尝试 ①响应原序 ②字节序 ③`x/text/collate`（Und root locale）排序，任一命中即通过；全不命中才判校验失败（记 error、放弃该区）。已实测大小写混合文件名下字节序 ≠ localeCompare。
4. **base 区 checksum 的 auth 重建**：config 响应不含 auth 对象，但发布时 auth 已物化进 `.claude/settings.json` 的 `env.ANTHROPIC_BASE_URL` / `env.ANTHROPIC_AUTH_TOKEN`（值 = tokenPlaceholder 原文）。daemon 从该文件内容反推 `{ mode: "newapi-token", baseUrl, tokenPlaceholder }` 参与复算。
5. **`skills/`、`rules/leycode/` 整目录替换的触发条件收窄**：仅当「本轮载荷含该目录文件」或「上一份 manifest 记录过该目录文件」才执行整目录替换——Leycode 从未管理过该目录时不触碰（避免误删用户个人 `~/.claude/skills/`）。Leycode 一旦管理过，行为与 spec 一致（目录内用户手放文件不保留）。
6. **配置集从 `groups[]` 消失的歧义消解**：消失可能是「中台删除/解绑」也可能是「暂停下发（distribution_enabled=false）」。daemon 在消失瞬间调一次 `GET /api/device/me/profiles` 看 `bound`：仍 bound → 视为暂停下发，保留对账数据；不 bound → 清 `last_apply.groups[id]` / `pending_scopes[id]`，发 `binding_removed` 事件。
7. **state.json 扩展字段**（较设计 §8.1）：增 `server_url`、`account`、`profile_projects`（每绑定配置集最近一次下发的项目清单，UI 与 pending 判定用）；`bindings[]` 每项带 `name`/`slug`（展示用缓存）。
8. **logout 保活**：logout 清凭据与对账字段（保留 `project_paths`、`server_url`），daemon 转空闲态不退出（同设计 §8.2）。

## 探针实测回填（2026-07-06 · Win11 26200 / WSL 2.7.3 / Ubuntu）

`scripts/win-probe.ps1` + `win-probe-stdio.mjs` 已在目标 Windows 实测，结果详见 `docs/win-probe.md`。对本 plan 的影响：

- **✗ kill wsl.exe 不传导**：杀掉 wsl.exe 包装进程后 WSL 内进程仍存活 → main 崩溃会留孤儿 daemon。回填两道防护：daemon `--stdio` 启动时对 `$LEYCODE_DIR/daemon.lock` 取 `flock` 非阻塞排他锁，取不到即退出（D10 main.go）；壳侧每次拉起前 pkill 清理（壳 plan S5/S7 `beforeSpawn`）。
- ✓ 其余假设全部证实：stdin EOF → 进程退出（优雅停机路径成立）、stdio 管道 UTF-8 字节透传不加 `\r`、2MB 大行不截断、`WSL_UTF8=1` 生效、`wsl -l -v` 默认输出为无 BOM UTF-16LE + CRLF（解码启发式已覆盖）、`wslpath -u` 支持盘符与 `\\wsl$` UNC、`install -m 0755` 部署可行、`pkill`（procps-ng）可用、WSL 为 x86_64。

---

## 附录 A · stdio 协议（本 plan 与 Electron 壳 plan 的共同契约，两侧代码以此为准）

请求 → 响应（`data` 为下表内容；出错时 `{id, ok:false, error:{code,message}}`）：

| cmd | args | data |
|---|---|---|
| `status` | — | `DaemonSnapshot` |
| `adopt_device` | `{serverUrl, deviceId, deviceToken, syncEnabled, group:{id,slug,name}, account:{displayName,email}}` | `DaemonSnapshot` |
| `list_groups` | — | `{groups:[{id,slug,name,role}]}` |
| `list_profiles` | — | `{profiles:[{id,name,slug,updatedAt,distributionEnabled,bound}]}` |
| `set_group` | `{groupId}` | `DaemonSnapshot`（代理 `PUT /api/device/group`；本地清空全部绑定/对账/项目缓存，保留 project_paths） |
| `enable_binding` | `{profileId}` | `{profileId, name, slug, projects:[{slug,name,targetHint,enabled}], distributionPaused}` |
| `commit_binding_paths` | `{profileId, projectPaths: {<slug>: [wslPath,…]}}` | `DaemonSnapshot` |
| `cancel_binding` | `{profileId}` | `DaemonSnapshot` |
| `disable_binding` | `{profileId}` | `DaemonSnapshot` |
| `set_project_paths` | `{profileId, slug, paths:[…]}` | `DaemonSnapshot` |
| `set_sync` | `{enabled}` | `DaemonSnapshot` |
| `apply_now` | `{profileId?}` | `DaemonSnapshot`（apply 同步完成后返回） |
| `confirm_initial_apply` | — | `DaemonSnapshot` |
| `logout` | — | `DaemonSnapshot` |

事件（daemon → main，无 id）：

| event | payload | 触发 |
|---|---|---|
| `state_changed` | `{snapshot: DaemonSnapshot}` | 任何状态变化后（含每次命令处理完） |
| `config_available` | `{}` | check 轮询发现新配置（sync off 或未过首次确认） |
| `apply_result` | `{region:"base"\|"group", profileId?, profileName?, result:"changed"\|"noop"\|"partial"\|"fail", detail}` | 每区 apply 完成 |
| `auth_invalid` | `{message}` | 401/403，轮询挂起 |
| `base_state` | `{pending, disabled}` | basePending/baseDisabled 状态迁移时 |
| `poll_error` | `{message}` | 进入离线态（首次） |
| `poll_recovered` | `{}` | 网络恢复 |
| `binding_removed` | `{profileId, name}` | 配置集被中台删除（groups[] 缺席且 me/profiles 不再 bound） |

`DaemonSnapshot`（camelCase；TS 定义在壳 plan Task S2，Go 构造在本 plan Task D10，字段须逐一对齐）：

```jsonc
{
  "daemonVersion": "0.2.0",
  "loggedIn": true,
  "serverUrl": "http://127.0.0.1:3000",
  "deviceId": "dev-a1b2c3d4e5f6",
  "account": { "displayName": "张三", "email": "z@x.com" },     // 可 null
  "group": { "id": 3, "slug": "backend", "name": "后端团队" },  // 可 null
  "syncEnabled": true,
  "initialApplyConfirmed": true,
  "bindings": [ { "profileId": 11, "tool": "claude", "name": "支付组", "slug": "pay" } ],
  "projectPaths": { "11:pay-svc": ["/home/u/repo/pay-svc", "/home/u/work/pay-v2"] },
  "profileProjects": { "11": [ { "slug": "pay-svc", "name": "支付服务", "targetHint": "", "enabled": true } ] },
  "lastApply": {
    "base": { "revisionId": 42, "checksum": "ab…", "appliedAt": "2026-07-05T08:00:00Z" },   // 可 null
    "groups": { "11": { "revisionId": 57, "checksum": "cd…", "appliedAt": "…" } }
  },
  "pendingScopes": { "11": ["api"] },
  "failedFolders": { "11:pay-svc:/home/u/repo/pay-svc": "目标文件夹不可写" },
  "mappingInProgress": [12],
  "lastSeenEtag": "base:ab…|g11:cd…",
  "lastPollAt": "2026-07-05T08:00:00Z",
  "basePending": false,
  "baseDisabled": false,
  "configAvailable": false,
  "offline": false,
  "authInvalid": false,
  "lastError": ""
}
```

> wire 约定：字符串字段用空串表示「无」（`serverUrl`/`deviceId`/`lastSeenEtag`/`lastPollAt`/`lastError`）；仅 `account`、`group`、`lastApply.base` 用 `null`。

## 附录 B · hub 端点速查（已核对实装）

统一 `Authorization: Bearer ldk_…`；错误 `{error, message}`；`wait` 服务端钳制 [0,25]。

| 端点 | 用途 | 备注 |
|---|---|---|
| `GET /api/device/me/groups` | 组候选 | 也接受 device_token（切组场景） |
| `GET /api/device/me/profiles?tool=claude` | 可绑配置集 | `{profiles:[{id,name,slug,updatedAt,distributionEnabled,bound}]}` |
| `POST /api/device/binding` body `{tool,profileId}` | 增绑定（幂等） | 响应 `{bindings:[DeviceBindingDto]}`，Dto 含 `profileName/profileSlug/appliedChecksum/pendingScopes/boundAt` |
| `DELETE /api/device/binding?tool=claude&profileId=N` | 删绑定（幂等） | 同上响应 |
| `PUT /api/device/group` body `{groupId}` | 切组（清全部绑定） | 响应 `{ok, group:{id,slug,name}}` |
| `PUT /api/device/sync` body `{enabled}` | 同步开关 | 响应 `{ok, syncEnabled}` |
| `GET /api/device/config?tool=claude&ifNoneMatch=&wait=&intent=&force=` | 长轮询 | 200 → `DeviceConfigResponse`；304 空体；`force` 是字符串 `"0"/"1"` |
| `POST /api/device/apply/ack` | 回执 | body 见 Task D4；group 区必带 `profileId` |
| `POST /api/device/audit` | restore/error 上报 | `{action:"restore"\|"error", tool, region?, profileId?, revisionId?, checksum?, result:"ok"\|"fail", detail}` |
| `GET /api/device/settings` | 分发参数 | HTTP 头 `If-None-Match`/`ETag`（注意：这是真 HTTP 头，config 的是 query 参数）；`{clientSettings:{longPollWait,etagEnabled,failureRollback}}` |

`DeviceConfigResponse`：`{ base: {revisionId,checksum,files,newapiToken?}|null, basePending, baseDisabled, groups: [{profileId,revisionId,checksum,files,projects}], etag }`；`files[]` 元素 `{scope,path,content,executable}`（base 区 scope 恒 `"global"`，group 区 scope=项目 slug，仅 enabled 项目）；`projects[]` 元素 `{slug,name,targetHint,enabled}`（均 enabled=true）。复合 ETag `base:<ck|none>|g<pid>:<ck>|…` 按 profileId 升序。

## 附录 C · state.json 结构（0600）

```jsonc
{
  "server_url": "http://127.0.0.1:3000",
  "device_id": "dev-a1b2c3d4e5f6",
  "device_token": "ldk_…",
  "account": { "display_name": "张三", "email": "z@x.com" },
  "group": { "id": 3, "slug": "backend", "name": "后端团队" },
  "sync_enabled": true,
  "initial_apply_confirmed": true,
  "bindings": [ { "profile_id": 11, "tool": "claude", "name": "支付组", "slug": "pay" } ],
  "project_paths": { "11:pay-svc": ["/home/u/repo/pay-svc"] },        // 端侧唯一事实源；旧绑定条目保留
  "profile_projects": { "11": [ { "slug": "pay-svc", "name": "支付服务", "target_hint": "", "enabled": true } ] },
  "last_apply": {
    "base": { "revision_id": 42, "checksum": "…", "applied_at": "…" },
    "groups": { "11": { "revision_id": 57, "checksum": "…", "applied_at": "…" } }
  },
  "pending_scopes": { "11": ["api"] },
  "last_seen_etag": "base:…|g11:…",
  "last_poll_at": "2026-07-05T08:00:00Z"
}
```

## 任务索引（按顺序执行）

| 部分文件 | 任务 |
|---|---|
| [01-scaffold-state.md](01-scaffold-state.md) | D1 模块骨架+滚动日志 · D2 state.json 读写 |
| [02-canon-hubapi.md](02-canon-hubapi.md) | D3 checksum 复算（canon） · D4 中台 REST 客户端 |
| [03-stdio-applier.md](03-stdio-applier.md) | D5 stdio 服务 · D6 路径安全 · D7 单文件夹 apply 流水 |
| [04-region-poller.md](04-region-poller.md) | D8 区级编排 · D9 长轮询 |
| [05-core-integration.md](05-core-integration.md) | D10 core 状态机+main 接线 · D11 端到端集成+交叉编译（含 Self-check） |

## 文件结构总览

```
daemon/
├── go.mod                          # module leycode-daemon
├── cmd/leycode-daemon/main.go      # flags: --stdio / --version / --log-level
├── tools/gen-canon-fixtures.mjs    # Node 生成 checksum 兼容 fixtures（开发期工具）
└── internal/
    ├── logging/logging.go          # 按日滚动 JSON 文件日志 + 14 天清理
    ├── state/state.go              # state.json 读写（原子、0600）
    ├── canon/canon.go              # JS 兼容 canonical JSON + 三候选 checksum 试配
    │   └── testdata/fixtures.json
    ├── hubapi/{types,client}.go    # 中台 REST 客户端（camelCase wire、脱敏日志）
    ├── stdio/stdio.go              # JSON-lines 服务（请求分发 + 事件下推）
    ├── applier/{paths,manifest,folder,region}.go   # apply 流水
    ├── poller/poller.go            # 长轮询循环
    └── core/{core,commands,snapshot}.go            # 命令处理、状态机、事件
```

