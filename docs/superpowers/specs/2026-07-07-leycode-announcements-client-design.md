# Leycode Client · 公告接入设计（块五 5a 端侧）

| | |
|---|---|
| **文档类型** | 客户端功能设计（对应中台块五 5a · 公告） |
| **日期** | 2026-07-07 |
| **状态** | 已实装 |
| **关联** | 中台 `leycode-hub/docs/design/2026-06-30-leycode-platform-design.md` §四（D1/D2/D3/D5）、`docs/plans/2026-07-06-leycode-block5a-announcements-plan.md`（服务端已实装）；本仓库 `2026-07-04-leycode-client-design.md` §9.2 公告占位 / §9.5 预留通知 / §十四 遗留 |

> 中台块五 5a 已完成：`GET /api/device/announcements`（`device_token` 鉴权、独立 ETag、服务端按 isActive + 定向过滤后下发**全量 active 集**）。本设计把客户端设计 §十四 遗留的「公告接入」落地——替换首页占位卡 + 打通通知链路。协议与端侧行为全部沿中台设计拍板（D1/D5），本文不新增协议决定。

---

## 一、行为总览（全部沿中台拍板）

| 来源 | 拍板 | 端侧落法 |
|---|---|---|
| 中台 D1 | daemon 在**每轮 config 长轮询返回后**（200 或 304）顺带短拉一次公告端点，非独立长挂 | `poller.Run` 每轮 config 成功后调 `fetchAnnouncements`；config 网络失败的轮次跳过（同一服务器，多打一枪无意义） |
| 中台 D1 | 条件请求 `If-None-Match: <ann_etag>`，与 config ETag 完全解耦 | 真 HTTP 头（同 `Settings` 模式，非 config 的 query 参数）；`dist_etag_enabled=false` 时不带头（服务端也恒 200） |
| 中台 §4.4 | 200 响应 = 该组当前全量 active 集，端侧无需判过期/状态 | 全量替换本地缓存；304 保持不动 |
| 中台 D5 | 端侧去重：daemon 记「已展示公告 id 集」落 state.json；**新出现的 critical 立即弹窗**，warn/info 常规展示；集合中消失的同步移除展示 | `state.json` 加 `shown_announcement_ids`；摄取时 diff，新 id 逐条 emit `announcement_new`；已展示集**收敛为当前 active 集**（消失即出集，改期复活会再弹——视为重新生效，可接受） |
| 中台 D5 | 无服务端 ack；清 state 重弹可接受 | 不上报已读 |
| 客户端设计 §9.2 | 首页公告区占位「块五接入时替换数据源即可」 | 占位卡替换为真实列表 |
| 客户端设计 §9.5 | 系统通知预留「critical 公告」 | 新 NotifyKind `announcement_critical`，属 IMPORTANT 集（notifyLevel=important 也弹）；warn/info **不弹系统通知**（D5：常规展示） |
| 客户端设计 §9.5 | 托盘三态定义未含公告 | 托盘不受公告影响 |

## 二、daemon（Go，WSL 侧）

### 2.1 hubapi

```go
// types.go —— 与 hub DeviceAnnouncementItem / DeviceAnnouncementsResponse 逐字段对齐
type AnnouncementItem struct {
    ID          int64   `json:"id"`
    Level       string  `json:"level"` // info | warn | critical
    Title       string  `json:"title"`
    Body        string  `json:"body"`
    PublishedAt string  `json:"publishedAt"`
    ExpiresAt   *string `json:"expiresAt"`
}
type AnnouncementsResponse struct {
    Etag          string             `json:"etag"`
    Announcements []AnnouncementItem `json:"announcements"`
}

// client.go —— 真 HTTP If-None-Match / 响应体 etag（同 Settings 模式）
func (c *Client) Announcements(ctx, etag string) (*AnnouncementsResponse, bool /*notMod*/, error)
```

### 2.2 state.json 扩展（0600，沿既有原子写）

```
announcements            []Announcement  // 当前 active 集缓存（重启即显，304 轮次不丢展示）
announcements_etag       string
shown_announcement_ids   []int64         // D5 已展示集；每次摄取后收敛为当前 active 集
```

清空时机：`logout`、`set_group`（组变 → 可见集全换，etag 锚点失效）、`adopt_device`（换设备/账号）。

### 2.3 poller & core

- `poller.Hooks` 增 `AnnouncementsEtag() string` 与 `OnAnnouncements(*hubapi.AnnouncementsResponse)`；短拉失败只记 warn 日志（不计入 config 的连败/离线判定——公告是尽力而为的旁路）；401/403 也只记日志，重登录由 config 主路径驱动。
- `core.OnAnnouncements`：etag 与本地相同（`dist_etag_enabled=false` 恒 200 场景）→ 直接返回不落盘不广播；否则全量替换缓存 + etag，对比 `shown_announcement_ids` 找新 id，**逐条** emit `announcement_new {id, level, title}`（按 id 升序，与服务端下发序一致），已展示集置为当前集，落盘并 `state_changed` 广播。
- 快照 `Snapshot` 增 `announcements: []SnapAnnouncement`（id/level/title/body/publishedAt/expiresAt），renderer 唯一数据源。

## 三、Electron main

- `contract.ts`：`SnapAnnouncement` + `DaemonSnapshot.announcements`。
- `notify.ts`：`NotifyKind` 增 `announcement_critical`，加入 IMPORTANT 集。
- `index.ts onDaemonEvent`：`announcement_new` → 时间线一条 `info`（`新公告 · <级别>`，detail=标题）；`level === "critical"` → `sendNotification("announcement_critical", "紧急公告", <标题>, "home")`。事件不透传 renderer（renderer 靠快照）。

## 四、renderer（首页公告卡）

- 占位卡替换：列表渲染 `snapshot.announcements`——级别徽章（紧急=red / 提醒=amber / 通知=blue，对齐中台 web 配色语义）+ 左边框同色、标题、正文（`whitespace-pre-wrap`，纯文本渲染，与中台 web 一致）、发布时间 +（有 `expiresAt` 时）过期时间。
- 排序：critical 置顶，级内按 `publishedAt` 降序（`sortAnnouncements`，落 `home-selectors.ts` 配单测）。
- 空态：「暂无公告。」；未登录时首页本就不渲染，无额外处理。

## 五、测试

- `hubapi/client_test.go`：200（解析 + etag 透传）/ 304 / 无头。
- `poller/poller_test.go`：每轮 config（200 与 304）后各短拉一次；config 网络失败轮不拉。
- `core/core_test.go`：首次摄取全量为新 → 逐条 `announcement_new`；重复 etag 静默；撤回（集合缩小）后不重弹且缓存收敛；logout/set_group 清空。
- `state/state_test.go`：新字段 round-trip。
- `home-selectors.test.ts`：`sortAnnouncements` 排序。
- `notify.test.ts` 语义由现有 `shouldNotify` 表驱动覆盖（新 kind 进 IMPORTANT）。

## 六、范围外

- 公告已读回执 / 触达统计（中台 D5 明确不做）。
- warn/info 系统通知、托盘公告角标（§9.5 未定义，本期不加）。
- markdown 富渲染（中台 web 亦为纯文本 pre-wrap，保持一致）。
