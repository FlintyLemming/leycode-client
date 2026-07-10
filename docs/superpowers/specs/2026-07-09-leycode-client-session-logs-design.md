# Leycode 客户端 · 会话日志采集（块八端侧）设计

> 2026-07-09 · 与 `leycode-hub` 仓库 `docs/design/2026-07-09-leycode-session-logs-design.md`（中台侧）配套。本篇覆盖：vendor agentsview 布局、daemon 采集管道、双根扫描、状态文件、上传与开关、Electron UI、错误处理、测试。上传协议与数据 schema 以中台侧 spec §3/§4 为准，此处不重复列全。

---

## 一、定位

daemon 新增 **sessionlog 采集管道**（与 poller / applier 并列的独立模块）：从本机提取各 Coding Agent 的会话记录，用 vendor 的 agentsview 解析器归一化，按项目文件夹打标后增量上传中台。**采集支持面与 agentsview 对齐（约 40 种客户端），与 Profile 纳管面（claude/opencode）相互独立**——用户装了什么客户端就采什么，无需被 Leycode 分发配置。

关键决策（编号沿中台侧 spec §二）：D1 端侧解析上传归一化 JSON；D2 vendor 拷贝；D4 文件监听 + 分钟级合批、初次全量回灌；D5 无用户开关、不脱敏；D7 采集状态（指纹 / 游标）全在端侧；D10 单消息超 256KB 截断（**端侧执行**，上传前完成）。

## 二、vendor agentsview 布局

```
daemon/internal/agentsview/    ← 从 github.com/kenn-io/agentsview 拷入（MIT，保留版权头）
  parser/       解析器全集 + Registry（AgentDef：路径约定 / watch 定义 / ID 前缀）
  discovery/    会话文件发现（parser 包内 discovery.go 及其依赖，按上游包结构落位）
  …             按编译闭包拉入的最小依赖（timeutil 等）
tools/sync-agentsview.sh       ← 记录上游 commit、执行拷贝与裁剪；升级 = 重跑脚本 + 过测试
```

- **裁剪原则**：只拷 parser / discovery 及其编译必需依赖；不拷 sync 引擎、db、server、web、insight 等。
- **DB-backed 客户端**（Cursor / Windsurf 等读 SQLite 存储）：引入纯 Go 的 `modernc.org/sqlite`（无 cgo，不破坏交叉编译打包链）驱动对应 provider。
- vendor 目录不做本地魔改；确需修补时在管道层包装，保证可反复重拷。

## 三、采集管道

```
发现（双根扫描） → 指纹比对 → 解析（vendor parser） → 打标（cwd→项目） → 合批上传
        ▲                                                              │
        └── fsnotify 监听（Registry watch 定义）+ 30 分钟兜底全扫 ◄─────┘
```

### 3.1 发现：双根扫描

按 agentsview Registry 的 `DefaultDirs` / env 约定，对**两个 home 根**各扫一遍：

1. **WSL `$HOME`** —— CLI 类客户端（claude / codex / opencode / gemini / aider …）在 WSL 内的会话；
2. **Windows home**（`/mnt/c/Users/<用户>`）—— Windows 侧 IDE / 桌面客户端（Cursor / VS Code Copilot / Windsurf …）。Windows 用户名经 `cmd.exe /c echo %USERPROFILE%` 探测（复用现有 wsl 互操作路径），转换为 `/mnt/c/...`；探测失败则只扫 WSL 侧并记 warn 日志，不算错误。

同一 sessionKey 理论上只会出现在一个根下（各客户端数据目录不跨根）；若重复以 mtime 新者为准。

### 3.2 指纹与游标：`~/.leycode/sessionlog-state.json`

独立于 `state.json` 的采集状态文件（0600，JSON）：

```jsonc
{
  "version": 1,
  "files": { "<abs path>": { "size": 123, "mtimeNs": 456 } },        // 已处理指纹
  "sessions": { "<sessionKey>": { "uploadedOrdinal": 42, "tagHash": "…" } } // 已传游标 + 打标指纹
}
```

- 初次启动（无状态文件）= **全量回灌**：扫全部根、解析全部会话、从 ordinal 0 起上传。
- 文件 size/mtime 与指纹一致 → 跳过；变更 → 重新解析，取 `ordinal > uploadedOrdinal` 的消息为增量。
- 状态文件损坏 / 丢失 → 当作初次启动全量重传；中台 (account_id, session_key) + (session_id, ordinal) upsert 幂等去重（D7/D8），端侧无需自愈逻辑。
- `tagHash` 记录该会话上次上报的打标，绑定变更后用于识别需补报打标的存量会话。

### 3.3 解析

变更文件走 vendor parser 归一化为 ParsedSession / ParsedMessage。单文件 panic / 解析失败：recover + 记日志 + 跳过该文件，不阻塞整批（沿 agentsview 的 MalformedLines 容错口径）。上传前执行 D10 截断（content / thinking / toolCalls.inputJSON / toolResults.contentRaw 各 256KB，置 `truncated`）。

### 3.4 打标：cwd → (profileId, projectSlug, matchedFolder)

- 数据源：`state.json` 既有 `ProjectPaths`（`"<profileId>:<slug>" → [文件夹…]`）。
- 匹配：session.cwd 对全部绑定文件夹做**最长前缀匹配**（按路径段边界，`/a/b` 匹配 `/a/b/sub` 不匹配 `/a/bc`）；命中即产出 tag，未命中 tag=null（中台按「未绑定」处理，D3）。
- Windows 侧会话的 cwd 是 Windows 路径（`C:\…`）：匹配前经 wslpath 语义规范化为 `/mnt/c/...` 再比对。
- **绑定变更**（配置集启停 / 文件夹增删）：对 state 内全部已知会话重算打标，`tagHash` 变化者以「仅头 + tag、空 messages」形式补报（协议允许，中台侧 §4.1）。

### 3.5 触发与合批上传

- **fsnotify 监听**：按 Registry 的 `WatchSubdirs` / `WatchRootsFunc` / `ShallowWatch` 定义对两根建 watch；事件进 debounce 队列，**静默 90 秒后合批**处理（常量，本期不做配置）。
- **兜底全扫**：每 30 分钟一次指纹全扫（防 watch 丢事件 / 目录后建）。
- **上传**：合批结果按 **5MB 上限分片**串行 POST `/api/device/sessions/batch`（设备令牌）；单会话消息过多时跨片续传（游标推进以 ack 为准）。逐会话 ack：ok 者推进 `uploadedOrdinal` 与指纹；失败者保留游标待下批重试。
- **退避**：网络错误 / 5xx 指数退避（30s 起，上限 15 分钟）；413 分片减半重试；401 停管道并触发既有「需要重新登录」流程；403 `SESSION_LOG_DISABLED` 视为开关关闭。

### 3.6 开关

`GET /api/device/settings` 的 `sessionLogEnabled`（daemon 既有 settings 轮询路径）：

- `false` → 停 watch、停上传、停兜底扫描；本地状态文件保留。
- `true` 恢复 → 重建 watch + 立即一次指纹全扫（追平关停期间的增量）。
- 无用户级开关（D5）。

## 四、Electron UI

设置页新增「会话日志」区块，**只读**：

| 项 | 内容 |
|----|------|
| 采集状态 | 开启 / 已由服务器关闭 |
| 上次上传 | 时间 + 该批会话数 |
| 累计 | 已上传会话数（daemon 状态内计数） |
| 最近错误 | 最近一次上传失败摘要（无则不显示） |

数据经既有 stdio JSON-lines 通道由 daemon 上报（新增 `sessionlog.status` 消息）。首页与托盘不加入口、不发通知（采集是后台行为，失败只在设置页与日志中体现）。

## 五、错误处理汇总

| 场景 | 行为 |
|------|------|
| Windows home 探测失败 | 只扫 WSL 根，warn 日志，不报错 |
| 单文件解析失败 / panic | recover + 日志 + 跳过，计入 status 错误摘要 |
| 网络 / 5xx | 指数退避，游标不推进，恢复自动续传 |
| 413 | 分片减半重试（下限 256KB，仍失败则跳过该会话并记错） |
| 401 | 停管道 + 既有重新登录流程 |
| 403 SESSION_LOG_DISABLED | 按开关关闭处理 |
| 状态文件损坏 | 重建 = 全量重传（服务端幂等吸收） |
| watch 建立失败（inotify 上限等） | 降级为仅 30 分钟兜底扫描，warn 日志 |

## 六、测试（全部不依赖 Windows）

- **vendor parser 回归**：从 agentsview 上游 testdata 抽样各客户端 fixture，vendor 后跑通解析（sync-agentsview.sh 升级后的守门测试）。
- **管道单测**：指纹比对（新增 / 变更 / 不变 / 删除）、增量切片（uploadedOrdinal 推进 / ack 部分失败）、最长前缀打标（段边界 / Windows 路径规范化 / 绑定变更补报）、D10 截断、5MB 分片与 413 减半、开关启停、状态文件损坏重建。
- **hubapi 契约**：batch 请求 / 响应 mock 往返（形状与中台侧 spec §4.1 对齐）。
- **手测清单**（追加到 README）：真机首启全量回灌可见于中台；进行中会话分钟级出现增量；hub 关总开关后设置页显示「已由服务器关闭」且不再上传；Cursor（Windows 侧）会话可见。
