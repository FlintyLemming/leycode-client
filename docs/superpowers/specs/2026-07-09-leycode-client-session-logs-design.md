# Leycode 客户端 · 会话日志采集（块八端侧）设计

> 2026-07-09 · rev2（评审修订：改为 Provider 同步模型、SQLite/CGO 决策、generation 替换协议、状态命名空间隔离、消息大小上限、MIT 合规、UI 状态字段）。与 `leycode-hub` 仓库 `docs/design/2026-07-09-leycode-session-logs-design.md`（中台侧）配套。上传协议与数据 schema 以中台侧 spec §3/§4 为准。

---

## 一、定位

daemon 新增 **sessionlog 采集管道**（与 poller / applier 并列的独立模块）：从本机提取各 Coding Agent 的会话记录，用 vendor 的 agentsview Provider 层归一化，按项目文件夹打标后增量上传中台。**采集支持面与 agentsview（固定上游 commit）对齐，与 Profile 纳管面（claude/opencode）相互独立**——用户装了什么客户端就采什么，无需被 Leycode 分发配置。

关键决策（编号沿中台侧 spec §二）：D1 端侧解析上传归一化 JSON；D2 vendor 拷贝（rev2：含 Provider 层 + 受控 patch，见 §二）；D4 文件监听 + 分钟级合批、初次全量回灌；D5 无用户开关、不脱敏；D7 采集状态全在端侧；D10 消息大小双重上限（**端侧执行**，上传前完成）；D11 generation / writeMode 替换协议；D14 SQLite 经受控 patch 迁 modernc（CGO 保持关闭）。

## 二、vendor agentsview 布局

```
daemon/internal/agentsview/        ← 从 github.com/kenn-io/agentsview 固定 commit 拷入
  LICENSE                          ← 上游完整 MIT LICENSE 原文（合规必需：上游多数源文件无版权头，
                                      仅靠"保留版权头"不满足 MIT；最终分发包一并携带）
  UPSTREAM                         ← 记录上游 commit hash + 拷贝日期 + patch 序列指纹
  parser/                          ← parser 包整包：Provider 层（provider.go / capabilities /
                                      termination / content …）+ 全部 provider 实现 + Registry
  …                                ← 按编译闭包拉入的最小依赖（timeutil 等）
tools/sync-agentsview.sh           ← 执行拷贝 + 应用 patch 序列 + 跑守门测试；升级 = 换 commit 重跑
tools/agentsview-patches/*.patch   ← 受控 patch 序列（vendor 魔改的唯一途径）
```

- **消费入口是 Provider 层**（`ProviderFactories()` → `Provider` 接口），不是裸 parser 函数。Provider 完整拥有：逻辑 source 身份（SourceRef）、多文件 / sidecar / SQLite 多会话容器、changed-path → source 反向解析（`SourcesForChangedPath`）、复合指纹（`SourceFingerprint`：Key/Size/MTimeNS/Inode/Device/Hash）、增量解析与强制全量替换（`ParseIncremental` / `IncrementalNeedsFullParse` / `ForceReplace`）。绕开 Provider 自造"目录扫描 + 单文件 size/mtime"会漏掉 OpenCode message/part sidecar、SQLite WAL 更新、多会话容器的局部变更，无法兑现"与 agentsview 支持面一致"。
- **裁剪原则**：只拷 parser 包及其编译必需依赖；不拷 sync 引擎、db、server、web、insight 等。
- **D14 · SQLite 驱动 patch**：daemon 构建链固定 `CGO_ENABLED=0`（`scripts/build-daemon.mjs`），而上游 parser 直接 blank-import `mattn/go-sqlite3`（cgo，CGO off 下运行必炸）。二选一取**受控 patch 迁 `modernc.org/sqlite`（纯 Go）**：把 ~17 处 `sql.Open("sqlite3", …)` 与 `sqlite_dsn.go` 收敛为统一 `openSQLite(dsn)` shim（驱动名 `sqlite3`→`sqlite`、DSN 参数逐个适配，`mode=ro` 等语义对齐），blank import 全部替换。不选 CGO 构建的理由：交叉编译（macOS/Windows 开发机 → linux/amd64）需引入 C 交叉工具链，破坏 `npm run dev` / `dist:win` 本地链路。
- **守门测试**：`CGO_ENABLED=0 go test` 跑上游 testdata 中 SQLite 类客户端（cursor / windsurf / opencode / zed …）与 JSONL 类客户端的 fixture 抽样；sync-agentsview.sh 每次升级后必须全绿。
- 除 patch 序列外 vendor 目录零改动，保证可反复重拷、patch 冲突即升级信号。

## 三、采集管道

```
ProviderFactories(roots=双根) ──► Discover → [SourceRef]
                                   WatchPlan → fsnotify 监听
        changed path ──► SourcesForChangedPath → 受影响 SourceRef
                                   │
                    Fingerprint(SourceRef) 与状态比对
                                   │ 变更
              ┌────────────────────┴───────────────────┐
      有增量状态且支持增量                        首见 / NeedsFullParse / ForceReplace
    ParseIncremental(offset,                          Parse（全量，多会话容器
      startOrdinal, lastEntryUUID)                      逐 session 产出）
              │ Applied                                       │
      append 增量消息                                  generation+1 全量替换
              └────────────► 打标 → 合批上传 ◄────────────────┘
```

### 3.1 发现与监听：双根 + WatchPlan

- 每个 ProviderFactory 以 `ProviderConfig{ Roots: [WSL $HOME 派生根, /mnt/c/Users/<用户> 派生根], Machine: <deviceId> }` 实例化（Roots 本就是多根语义）。Windows 用户名经 `cmd.exe /c echo %USERPROFILE%` 探测；失败则只用 WSL 根，warn 日志，不算错误。
- fsnotify 按各 Provider 的 `WatchPlan` 建监听；事件路径经 `SourcesForChangedPath` 反向解析为受影响 source（覆盖 sidecar / WAL / 多会话容器）。事件进 debounce 队列，**静默 90 秒后合批**处理（常量，本期不做配置）。
- **兜底全扫**：每 30 分钟一次 Discover + Fingerprint 全比对（防 watch 丢事件 / 目录后建 / WatchPlan 未覆盖面）。

### 3.2 状态：按身份命名空间隔离

状态文件：`~/.leycode/sessionlog/<sha256(serverURL + "|" + accountId) 前 16 hex>.json`（0600）。换账号 / 换服务器各用各的状态，互不污染（现状 logout 保留 `project_paths`、解绑不清 `ProjectPaths`，若共用状态会用旧游标跳过新账号的历史、用失效 profileId 打标）。当前身份取自 `state.json`；未登录时管道不启动。

```jsonc
{
  "version": 1,
  "sources": {                       // key = SourceFingerprint.Key（provider 身份，非裸路径）
    "<fingerprintKey>": { "size": 0, "mtimeNs": 0, "inode": 0, "device": 0, "hash": "" }
  },
  "sessions": {                      // key = sessionKey（带 agent 前缀）
    "<sessionKey>": {
      "sourceKey": "…",             // 反查 source
      "generation": 3,               // 当前服务端 active 代（D11）
      "nextOrdinal": 42,             // 已确认上传的消息数（0-based：ordinal < nextOrdinal 已传；初值 0，
                                     //  从 ordinal 0 起传——显式定义，杜绝"零值 + 过滤 >0"漏掉 ordinal 0）
      "incremental": { "offset": 12345, "lastEntryUUID": "…" },  // ParseIncremental 状态（Claude DAG fork 检测等）
      "cwd": "/home/u/work/web",    // 打标重算数据源（免重解析）
      "lastTag": { "profileId": 3, "projectSlug": "web", "matchedFolder": "…" },  // 或 null
      "permanentFail": false         // ack retryable=false 置位；source 指纹变化时复位
    }
  },
  "status": {                        // Electron UI 展示（§四）
    "lastUploadAt": "…", "lastBatchSessions": 0,
    "totalUploadedSessions": 0,      // 唯一会话数（sessions 表大小的持久化镜像）
    "lastError": ""                  // 空 = 无
  }
}
```

- 状态文件损坏 / 丢失 → 当作初次启动全量回灌；服务端 (account_id, source_device_id, session_key) + generation 协议幂等吸收（D7/D8）。

### 3.3 解析：增量优先，替换兜底

- 指纹变更的 source 先试 `ParseIncremental(offset, startOrdinal=nextOrdinal, lastEntryUUID)`：
  - `IncrementalApplied` → 增量消息以 **writeMode=append** 上传，成功后推进 offset / lastEntryUUID / nextOrdinal；
  - `IncrementalNoNewData` → 只更新指纹；
  - `IncrementalUnsupported` / `IncrementalNeedsFullParse`、或全量 Parse 结果带 `ForceReplace` → 走**全量替换**：`Parse` 重出该 source 全部会话，每会话 `generation+1`、**writeMode=replace** 上传（服务端原子切代，见 §3.5）。消息可能重排 / 缩短 / 删除，替换是唯一正确语义，逐 ordinal upsert 不够。
- 多会话容器：`ParseOutcome.Results` 逐会话处理；`SourceErrors`（含 `Retryable`）逐会话记录，不拖累同容器其他会话；`SkipReason` 非零按 provider 语义静默跳过。
- 单 source 解析 panic：recover + 日志 + 跳过，计入 status.lastError。
- **D10 消息大小（上传前执行）**：字段级 256KB（content / thinking / toolCalls[].inputJSON / toolResults[].contentRaw）+ **单消息序列化后总上限 1MB**（含全部字段与 JSON 结构开销，留服务端 5MB body 的安全余量）。截断按 UTF-8 字符边界，顺序 toolResults → toolCalls.input → thinking → content，命中即置 `truncated`。
- 消息 `timestamp` 可为 null（部分 parser 不提供），原样上传，不造伪时间。

### 3.4 打标：cwd → (profileId, projectSlug, matchedFolder)

- 数据源：**当前有效绑定** = `state.json` 的 `Bindings` ∩ `ProjectPaths`（以 Bindings 现存的 profileId 过滤 ProjectPaths，**不遍历历史残留**——logout / 解绑都不清 ProjectPaths，直接遍历会用失效 profileId 打标）。
- 匹配：session.cwd 对有效绑定文件夹做**最长前缀匹配**（按路径段边界，`/a/b` 匹配 `/a/b/sub` 不匹配 `/a/bc`）；未命中 tag=null（中台按「未绑定」处理，D3）。Windows 侧 cwd（`C:\…`）先规范化为 `/mnt/c/...` 再比对。
- **绑定变更**（配置集启停 / 文件夹增删 / 换组）：用状态里每会话的 `cwd` 重算（免重解析），`lastTag` 变化者以「仅头 + tag、空 messages、writeMode=append」补报（协议允许，中台侧 §4.1）。

### 3.5 上传：合批、分片、替换切代、resync

- 合批结果按 **5MB body 上限分片**串行 POST `/api/device/sessions/batch`（设备令牌）。
- **append**：携带 `generation`（现值）。服务端仅接受 generation 匹配的 append；ack 返回 `nextOrdinal`，客户端以 ack 为准推进（服务端视角优先）。
- **replace 跨分片**：所有分片携带新 `generation`，最后一片 `final=true`；服务端收到 final 才原子切换 active generation（详见中台侧 §4.1）。中途失败重试整代（同 generation 重发幂等）。
- **resync**：ack 可返回 `resync: "full"`（服务端不认识该会话 / generation 不匹配 / 会话已被保留清理删除）→ 客户端对该会话走全量替换流程重传。重传后若再次落入清理窗口被删，客户端不会再传（游标已推进、文件无变化），不成环。
- **retryable=false** 的 ack 错误 → 置 `permanentFail`，跳过该会话直到其 source 指纹再次变化；retryable 错误保留游标下批重试。
- **退避**：网络错误 / 5xx 指数退避（30s 起，上限 15 分钟）。

### 3.6 开关

`GET /api/device/settings` 响应 `clientSettings.sessionLogEnabled`（该对象既有 ETag 计入，daemon 既有 settings 轮询路径）：

- `false` → 停 watch、停上传、停兜底扫描；本地状态保留。
- `true` 恢复 → 重建 watch + 立即一次全扫（追平关停期间的增量）。
- 无用户级开关（D5）。

## 四、Electron UI

设置页新增「会话日志」区块，**只读**，数据 = 状态文件 `status` 节（§3.2），经既有 stdio JSON-lines 通道由 daemon 上报（新增 `sessionlog.status` 消息，字段与 status 节一一对应）：

| 项 | 来源 |
|----|------|
| 采集状态 | 开启 / 已由服务器关闭（sessionLogEnabled） |
| 上次上传 | `lastUploadAt` + `lastBatchSessions`（该批会话数） |
| 累计 | `totalUploadedSessions`（**唯一会话数**，非批次数） |
| 最近错误 | `lastError`（空则不显示该行） |

首页与托盘不加入口、不发通知（采集是后台行为，失败只在设置页与日志中体现）。

## 五、错误处理汇总

| 场景 | 行为 |
|------|------|
| Windows home 探测失败 | 只扫 WSL 根，warn 日志，不报错 |
| 单 source 解析失败 / panic | recover + 日志 + 跳过，计入 status.lastError |
| 多会话容器内单会话失败 | 按 SourceError 逐会话记录（含 Retryable），不拖累同容器其他会话 |
| 网络 / 5xx | 指数退避，游标不推进，恢复自动续传 |
| 413 | 分片减半重试（下限 256KB；单条消息经 D10 后必 <1MB，不会卡死） |
| 401 `DEVICE_TOKEN_INVALID` | 停管道 + 既有重新登录流程 |
| 403 **按错误码分流**（客户端现状把所有 403 视为鉴权失败，必须先改） | `SESSION_LOG_DISABLED` → 按开关关闭处理；`DEVICE_GROUP_FORBIDDEN` → 既有重新登录选组流程 |
| ack `resync:"full"` | 该会话全量替换重传（§3.5） |
| ack `retryable:false` | 置 permanentFail，source 指纹变化前不再重试 |
| 状态文件损坏 | 重建 = 全量重灌（服务端幂等吸收） |
| watch 建立失败（inotify 上限等） | 降级为仅 30 分钟兜底扫描，warn 日志 |

## 六、测试（全部不依赖 Windows）

- **vendor 守门**：`CGO_ENABLED=0` 下跑上游 testdata fixture 抽样——SQLite 类（cursor / windsurf / opencode / zed …，验证 modernc patch）+ JSONL 类；sync-agentsview.sh 升级后的必过门。
- **管道单测**：
  - Provider 消费：Discover/Fingerprint 比对（复合指纹各字段变化）、SourcesForChangedPath 驱动的变更归因（sidecar / 容器局部变更）、ParseIncremental 三态 + NeedsFullParse → 替换、ForceReplace、SourceErrors 隔离、SkipReason；
  - 游标与替换：nextOrdinal 从 0 起（ordinal 0 不漏）、ack 推进、generation 递增、replace 跨分片 final 语义、resync 全量重传且不成环、permanentFail 置位与指纹变化复位；
  - 状态：身份命名空间隔离（换账号不串游标 / 不串打标）、损坏重建；
  - 打标：有效绑定过滤（历史 ProjectPaths 残留不参与）、最长前缀段边界、Windows 路径规范化、绑定变更用 cwd 重算补报；
  - D10：字段级 + 总量双上限、UTF-8 边界、截断顺序；5MB 分片与 413 减半；
  - 开关启停与错误码分流（SESSION_LOG_DISABLED vs DEVICE_GROUP_FORBIDDEN）。
- **hubapi 契约**：batch 请求 / 响应 mock 往返（generation / writeMode / final / ack{nextOrdinal,resync,retryable} 与中台侧 spec §4.1 对齐）。
- **手测清单**（追加到 README）：真机首启全量回灌可见于中台；进行中会话分钟级出现增量；compact / 重排后中台消息与本地一致（替换生效）；hub 关总开关后设置页显示「已由服务器关闭」且不再上传；Cursor（Windows 侧 SQLite）会话可见；换账号登录后不跳过历史、不串打标。
