# Leycode Electron 壳 Plan · Part 5/6 — Task S8–S9（托盘/通知/首页）

> 本文件是该实现计划的一部分。全局约束、契约附录与任务索引见 [00-overview.md](00-overview.md)——执行任何任务前先读它。任务按编号顺序执行。

### Task S8: 托盘三态 + 系统通知 + 本地事件时间线

**Files:**
- Create: `src/main/timeline.ts`
- Create: `src/main/notify.ts`
- Create: `src/main/tray.ts`
- Modify: `src/main/index.ts`（接线：tray 创建、`onDaemonEvent`/`getTimeline` 挂钩）
- Test: `src/main/tray-state.test.ts`

**Interfaces:**
- Produces:
  - `timeline.ts`：`class Timeline { push(kind, title, detail): TimelineEvent; list(): TimelineEvent[] }`（内存环形 50 条，新在前）
  - `notify.ts`：`NotifyKind = "config_available"|"apply_fail"|"pending_paths"|"auth_invalid"|"binding_removed"|"daemon_down"`、`shouldNotify(level, kind): boolean`、`sendNotification(ctx, kind, title, body, tab)`（点击 → 显窗 + `focus_tab`）
  - `tray.ts`：`trayStateOf(snapshot, daemonStatus): "normal"|"attention"|"error"`（纯函数）、`createTray(ctx): { update(): void; destroy(): void }`
- 规则：
  - 托盘三态（设计 §9.5）：`error` = authInvalid ∥ failedFolders 非空 ∥ lastError 非空 ∥ daemon failures ≥ 5；`attention` = configAvailable ∥ 任一 pendingScopes 非空 ∥ mappingInProgress 非空；否则 `normal`。图标复用 `resources/tray-normal.png` / `tray-drift.png`（橙）/ `tray-critical.png`（红）。
  - 通知级别（设置页）：`all` 全放行；`important` 只放 `apply_fail`/`pending_paths`/`auth_invalid`/`daemon_down`；`silent` 全禁。网络断连**不**弹通知（设计 §十），只进时间线。
  - 托盘右键菜单：`账号@组 · 上次同步 x 分钟前`（禁用行）→ `自动同步`（checkbox → set_sync）→ `立即应用`（未确认前禁用）→ `显示主窗口` → `退出`。左键显窗聚焦。
- Consumes: S2 contract、S7 `Ctx`。

- [ ] **Step 1: 写 trayStateOf / shouldNotify / Timeline 失败测试**

`src/main/tray-state.test.ts`：

```ts
// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { DaemonProcStatus, DaemonSnapshot } from "@shared/contract";
import { trayStateOf } from "./tray";
import { shouldNotify } from "./notify";
import { Timeline } from "./timeline";

const proc = (over: Partial<DaemonProcStatus> = {}): DaemonProcStatus =>
  ({ running: true, restarting: false, failures: 0, daemonVersion: "x", ...over });
const snap = (over: Partial<DaemonSnapshot> = {}): DaemonSnapshot =>
  ({
    daemonVersion: "x", loggedIn: true, serverUrl: "", deviceId: "d", account: null, group: null,
    syncEnabled: true, initialApplyConfirmed: true, bindings: [], projectPaths: {}, profileProjects: {},
    lastApply: { base: null, groups: {} }, pendingScopes: {}, failedFolders: {}, mappingInProgress: [],
    lastSeenEtag: "", lastPollAt: "", basePending: false, baseDisabled: false,
    configAvailable: false, offline: false, authInvalid: false, lastError: "",
    ...over,
  }) as DaemonSnapshot;

describe("trayStateOf", () => {
  it("正常态", () => expect(trayStateOf(snap(), proc())).toBe("normal"));
  it("有新配置/待选文件夹 → attention", () => {
    expect(trayStateOf(snap({ configAvailable: true }), proc())).toBe("attention");
    expect(trayStateOf(snap({ pendingScopes: { "11": ["api"] } }), proc())).toBe("attention");
  });
  it("鉴权失效/apply 失败/daemon 不可用 → error（优先于 attention）", () => {
    expect(trayStateOf(snap({ authInvalid: true, configAvailable: true }), proc())).toBe("error");
    expect(trayStateOf(snap({ failedFolders: { k: "x" } }), proc())).toBe("error");
    expect(trayStateOf(snap(), proc({ running: false, failures: 5 }))).toBe("error");
  });
  it("快照缺席（daemon 启动中）→ normal", () => expect(trayStateOf(null, proc())).toBe("normal"));
});

describe("shouldNotify", () => {
  it("important 级只放重要类", () => {
    expect(shouldNotify("important", "apply_fail")).toBe(true);
    expect(shouldNotify("important", "config_available")).toBe(false);
  });
  it("silent 全禁、all 全放", () => {
    expect(shouldNotify("silent", "auth_invalid")).toBe(false);
    expect(shouldNotify("all", "binding_removed")).toBe(true);
  });
});

describe("Timeline", () => {
  it("环形 50 条、新在前", () => {
    const t = new Timeline();
    for (let i = 0; i < 60; i++) t.push("info", `t${i}`, "");
    const list = t.list();
    expect(list).toHaveLength(50);
    expect(list[0].title).toBe("t59");
    expect(list[0].id).toBeGreaterThan(list[1].id);
  });
});
```

Run: `npx vitest run src/main/tray-state.test.ts` → FAIL

- [ ] **Step 2: 实现 timeline.ts**

```ts
import type { TimelineEvent } from "@shared/contract";

const CAP = 50;

/** 本地事件时间线：内存态、近 50 条、不持久化（spec §7.4）。 */
export class Timeline {
  private events: TimelineEvent[] = [];
  private nextId = 1;

  push(kind: TimelineEvent["kind"], title: string, detail: string): TimelineEvent {
    const ev: TimelineEvent = { id: this.nextId++, at: new Date().toISOString(), kind, title, detail };
    this.events = [ev, ...this.events].slice(0, CAP);
    return ev;
  }

  list(): TimelineEvent[] {
    return [...this.events];
  }
}
```

- [ ] **Step 3: 实现 notify.ts**

```ts
import { Notification } from "electron";
import type { LocalSettings } from "@shared/contract";
import type { Ctx } from "./index";

export type NotifyKind =
  | "config_available"
  | "apply_fail"
  | "pending_paths"
  | "auth_invalid"
  | "binding_removed"
  | "daemon_down";

const IMPORTANT: ReadonlySet<NotifyKind> = new Set(["apply_fail", "pending_paths", "auth_invalid", "daemon_down"]);

export function shouldNotify(level: LocalSettings["notifyLevel"], kind: NotifyKind): boolean {
  if (level === "silent") return false;
  if (level === "important") return IMPORTANT.has(kind);
  return true;
}

export function sendNotification(ctx: Ctx, kind: NotifyKind, title: string, body: string, tab: "home" | "config" | "settings"): void {
  const level = ctx.settings.get().notifyLevel;
  ctx.log.child("notify").info(title, { kind, level, body });
  if (!shouldNotify(level, kind) || !Notification.isSupported()) return;
  const n = new Notification({ title, body });
  n.on("click", () => {
    ctx.win?.show();
    ctx.win?.focus();
    ctx.send("focus_tab", { tab });
  });
  n.show();
}
```

- [ ] **Step 4: 实现 tray.ts**

```ts
import { Menu, Tray, app, nativeImage } from "electron";
import path from "node:path";
import type { DaemonProcStatus, DaemonSnapshot } from "@shared/contract";
import type { Ctx } from "./index";

export type TrayState = "normal" | "attention" | "error";

export function trayStateOf(snapshot: DaemonSnapshot | null, daemon: DaemonProcStatus): TrayState {
  if (!daemon.running && daemon.failures >= 5) return "error";
  if (!snapshot) return "normal";
  if (snapshot.authInvalid || snapshot.lastError !== "" || Object.keys(snapshot.failedFolders).length > 0) return "error";
  if (
    snapshot.configAvailable ||
    snapshot.mappingInProgress.length > 0 ||
    Object.values(snapshot.pendingScopes).some((s) => s.length > 0)
  ) {
    return "attention";
  }
  return "normal";
}

function lastSyncLabel(lastPollAt: string): string {
  if (!lastPollAt) return "尚未同步";
  const mins = Math.max(0, Math.round((Date.now() - new Date(lastPollAt).getTime()) / 60000));
  return mins === 0 ? "上次同步 刚刚" : `上次同步 ${mins} 分钟前`;
}

const ICONS: Record<TrayState, string> = {
  normal: "tray-normal.png",
  attention: "tray-drift.png",
  error: "tray-critical.png",
};

export function createTray(ctx: Ctx): { update(): void; destroy(): void } {
  const iconPath = (f: string) => path.join(__dirname, "../../resources", f);
  const tray = new Tray(nativeImage.createFromPath(iconPath(ICONS.normal)));
  tray.setToolTip("Leycode 客户端");
  tray.on("click", () => {
    ctx.win?.show();
    ctx.win?.focus();
  });

  const update = () => {
    const snap = ctx.snapshot;
    const daemon = ctx.daemon?.status() ?? { running: false, restarting: false, failures: 0, daemonVersion: "" };
    const state = trayStateOf(snap, daemon);
    tray.setImage(nativeImage.createFromPath(iconPath(ICONS[state])));
    const who = snap?.loggedIn ? `${snap.account?.displayName ?? "?"}@${snap.group?.slug ?? "?"}` : "未登录";
    tray.setToolTip(snap?.offline ? `Leycode · ${who} · 离线，等待网络恢复` : `Leycode · ${who}`);
    const menu = Menu.buildFromTemplate([
      { label: `Leycode · ${who} · ${lastSyncLabel(snap?.lastPollAt ?? "")}`, enabled: false },
      { type: "separator" },
      {
        label: "自动同步",
        type: "checkbox",
        checked: snap?.syncEnabled ?? false,
        enabled: !!snap?.loggedIn,
        click: (item) => {
          void ctx.daemon?.request("set_sync", { enabled: item.checked }).catch((err) => {
            ctx.log.warn("托盘切换同步失败", { err: String(err) });
            update(); // 还原勾选
          });
        },
      },
      {
        label: snap?.configAvailable ? "立即应用（有新配置）" : "立即应用",
        enabled: !!snap?.loggedIn && !!snap?.initialApplyConfirmed,
        click: () => {
          void ctx.daemon?.request("apply_now").catch((err) => ctx.log.warn("托盘立即应用失败", { err: String(err) }));
        },
      },
      { type: "separator" },
      { label: "显示主窗口", click: () => { ctx.win?.show(); ctx.win?.focus(); } },
      { label: "退出", click: () => app.quit() },
    ]);
    tray.setContextMenu(menu);
  };
  update();
  return { update, destroy: () => tray.destroy() };
}
```

- [ ] **Step 5: index.ts 接线**

在 `app.whenReady` 里 `ctx.win = createWindow(ctx);` 之后加：

```ts
  const timeline = new Timeline();
  const tray = createTray(ctx);
  ctx.getTimeline = () => timeline.list();

  const pushTimeline = (kind: Parameters<Timeline["push"]>[0], title: string, detail: string) => {
    ctx.send("timeline", timeline.push(kind, title, detail));
  };

  ctx.onDaemonEvent = (name, payload) => {
    const snap = ctx.snapshot;
    switch (name) {
      case "state_changed":
        break; // 快照广播已在 onEvent 主路径完成
      case "apply_result": {
        const p = payload as { region: string; profileName?: string; profileId?: number; result: string; detail: string };
        const target = p.region === "base" ? "基础配置" : p.profileName || `配置集 #${p.profileId}`;
        const labels: Record<string, string> = { changed: "已应用", noop: "无变化", partial: "部分待选文件夹", fail: "失败" };
        pushTimeline(p.result === "fail" ? "error" : "apply", `${target} · ${labels[p.result] ?? p.result}`, p.detail);
        if (p.result === "fail") sendNotification(ctx, "apply_fail", "配置应用失败", `${target}：${p.detail}`, "home");
        if (p.result === "partial") sendNotification(ctx, "pending_paths", "有项目待选文件夹", `${target}：${p.detail}`, "config");
        break;
      }
      case "config_available":
        pushTimeline("poll", "发现新配置", snap?.syncEnabled ? "等待首次确认" : "自动同步已关闭，可手动立即应用");
        sendNotification(ctx, "config_available", "有新配置可用", "点击查看并应用", "home");
        break;
      case "auth_invalid":
        pushTimeline("error", "需要重新登录", String((payload as { message?: string }).message ?? ""));
        sendNotification(ctx, "auth_invalid", "需要重新登录", "设备访问被拒绝（可能已被移出分组）", "settings");
        break;
      case "binding_removed": {
        const p = payload as { name?: string; profileId: number };
        pushTimeline("info", "配置集已被中台移除", `${p.name ?? p.profileId}（本地文件保留）`);
        sendNotification(ctx, "binding_removed", "配置集已被移除", `${p.name ?? p.profileId}，本地文件保留`, "config");
        break;
      }
      case "poll_error":
        pushTimeline("error", "与中台连接中断", String((payload as { message?: string }).message ?? ""));
        break; // 设计 §十：离线不弹系统通知
      case "poll_recovered":
        pushTimeline("info", "与中台连接已恢复", "");
        break;
      case "base_state": {
        const p = payload as { pending: boolean; disabled: boolean };
        if (p.pending) pushTimeline("info", "组织基础配置未就绪", "等待管理员发布");
        if (p.disabled) pushTimeline("info", "组织基础配置已暂停下发", "");
        break;
      }
      default:
        break;
    }
    tray.update();
  };

  // daemon 连拉失败 → 通知一次
  let daemonDownNotified = false;
  const origSend = ctx.send.bind(ctx);
  ctx.send = (name, payload) => {
    origSend(name, payload);
    if (name === "daemon_status") {
      const s = payload as { running: boolean; failures: number };
      if (!s.running && s.failures >= 5 && !daemonDownNotified) {
        daemonDownNotified = true;
        sendNotification(ctx, "daemon_down", "后台进程无法启动", "请打开日志目录排查", "settings");
      }
      if (s.running) daemonDownNotified = false;
      tray.update();
    }
    if (name === "snapshot") tray.update();
  };
```

对应 import：`Timeline`（./timeline）、`createTray`（./tray）、`sendNotification`（./notify）。`before-quit` 中在停 daemon 前调 `tray.destroy()`（tray 变量提升为模块级 `let trayHandle`）。

- [ ] **Step 6: 跑测试 + macOS 冒烟**

Run: `npx vitest run src/main/tray-state.test.ts && npm run typecheck`
Expected: PASS

Run: `npm run dev` → macOS 菜单栏出现托盘图标；右键菜单渲染（未登录态各项禁用）；退出正常。

- [ ] **Step 7: Commit**

```bash
git add src/main/timeline.ts src/main/notify.ts src/main/tray.ts src/main/tray-state.test.ts src/main/index.ts
git commit -m "feat(shell): 托盘三态/系统通知（分级）/本地事件时间线接线"
```

---

### Task S9: 首页（状态卡、配置集状态列表、公告占位、时间线）

**Files:**
- Modify(重写): `src/renderer/src/pages/home.tsx`
- Create: `src/renderer/src/pages/home-selectors.ts`
- Test: `src/renderer/src/pages/home-selectors.test.ts`

**Interfaces:**
- Produces:
  - `home-selectors.ts`：`profileStatusOf(snapshot, profileId): { kind: "applied"|"awaiting"|"partial"|"failed"|"mapping"; label: string }`、`folderCountOf(snapshot, profileId): number`、`relativeTime(iso: string): string`
- 规则（设计 §9.2）：
  - 配置集状态优先级：failed（failedFolders 有该 pid 前缀）> mapping（mappingInProgress 含 pid）> partial（pendingScopes[pid] 非空）> applied（lastApply.groups[pid] 存在）> awaiting。
  - 同步状态卡：Switch=syncEnabled（→ setSync）、上次同步时间、「立即应用」（未确认禁用）；base 行显示「组织基线 · 恒生效」+ 已应用 checksum 前 8 位 / basePending 警示「组织基础配置未就绪」/ baseDisabled「已暂停下发」；offline 横幅；lastError 红条。
  - configAvailable 时置顶提示条（sync off 或未确认时带「立即应用/应用初始配置」按钮）。
  - 公告卡空态：「公告功能待中台就绪」。时间线来自 store.timeline。
- Consumes: S7 store、S2 contract、现有 ui 组件（Card/Badge/Button/Switch/Separator/status-badge）。

- [ ] **Step 1: 写 selectors 失败测试**

`src/renderer/src/pages/home-selectors.test.ts`：

```ts
import { describe, expect, it } from "vitest";
import type { DaemonSnapshot } from "@shared/contract";
import { folderCountOf, profileStatusOf } from "./home-selectors";

const base = {
  daemonVersion: "x", loggedIn: true, serverUrl: "", deviceId: "d", account: null, group: null,
  syncEnabled: true, initialApplyConfirmed: true, bindings: [{ profileId: 11, tool: "claude", name: "支付", slug: "pay" }],
  projectPaths: { "11:a": ["/r/a"], "11:b": ["/r/b", "/r/b2"], "12:x": ["/r/x"] },
  profileProjects: {}, lastApply: { base: null, groups: {} }, pendingScopes: {}, failedFolders: {},
  mappingInProgress: [], lastSeenEtag: "", lastPollAt: "", basePending: false, baseDisabled: false,
  configAvailable: false, offline: false, authInvalid: false, lastError: "",
} as unknown as DaemonSnapshot;

describe("profileStatusOf", () => {
  it("failed 优先", () => {
    const s = { ...base, failedFolders: { "11:a|/r/a": "boom" }, pendingScopes: { "11": ["b"] } };
    expect(profileStatusOf(s as DaemonSnapshot, 11).kind).toBe("failed");
  });
  it("mapping > partial > applied > awaiting", () => {
    expect(profileStatusOf({ ...base, mappingInProgress: [11] } as DaemonSnapshot, 11).kind).toBe("mapping");
    expect(profileStatusOf({ ...base, pendingScopes: { "11": ["b"] } } as DaemonSnapshot, 11).kind).toBe("partial");
    expect(
      profileStatusOf({ ...base, lastApply: { base: null, groups: { "11": { revisionId: 1, checksum: "c", appliedAt: "t" } } } } as DaemonSnapshot, 11).kind,
    ).toBe("applied");
    expect(profileStatusOf(base, 11).kind).toBe("awaiting");
  });
});

describe("folderCountOf", () => {
  it("只数本配置集前缀的文件夹", () => {
    expect(folderCountOf(base, 11)).toBe(3);
    expect(folderCountOf(base, 12)).toBe(1);
  });
});
```

Run: `npx vitest run src/renderer/src/pages/home-selectors.test.ts` → FAIL

- [ ] **Step 2: 实现 home-selectors.ts**

```ts
import type { DaemonSnapshot } from "@shared/contract";

export interface ProfileStatus {
  kind: "applied" | "awaiting" | "partial" | "failed" | "mapping";
  label: string;
}

export function profileStatusOf(snap: DaemonSnapshot, profileId: number): ProfileStatus {
  const key = String(profileId);
  if (Object.keys(snap.failedFolders).some((k) => k.startsWith(`${key}:`))) {
    return { kind: "failed", label: "应用失败" };
  }
  if (snap.mappingInProgress.includes(profileId)) {
    return { kind: "mapping", label: "待完成文件夹映射" };
  }
  if ((snap.pendingScopes[key] ?? []).length > 0) {
    return { kind: "partial", label: "部分项目待选文件夹" };
  }
  if (snap.lastApply.groups[key]) {
    return { kind: "applied", label: "已应用" };
  }
  return { kind: "awaiting", label: "待应用" };
}

export function folderCountOf(snap: DaemonSnapshot, profileId: number): number {
  return Object.entries(snap.projectPaths)
    .filter(([k]) => k.startsWith(`${profileId}:`))
    .reduce((n, [, paths]) => n + paths.length, 0);
}

export function relativeTime(iso: string): string {
  if (!iso) return "从未";
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins <= 0) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `${hours} 小时前` : new Date(iso).toLocaleString("zh-CN");
}
```

Run: `npx vitest run src/renderer/src/pages/home-selectors.test.ts` → PASS

- [ ] **Step 3: 重写 home.tsx（完整文件）**

```tsx
import { Megaphone, Play, RefreshCw, TriangleAlert, WifiOff } from "lucide-react";
import { useToast } from "@/components/toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { useAction, useApp } from "@/store/app-store";
import { folderCountOf, profileStatusOf, relativeTime } from "./home-selectors";

const statusVariant: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  applied: "secondary",
  awaiting: "outline",
  partial: "default",
  mapping: "default",
  failed: "destructive",
};

export default function HomePage() {
  const { api, snapshot, timeline } = useApp();
  const toast = useToast();
  const run = useAction();
  if (!api || !snapshot) return null;
  const snap = snapshot;
  const err = (m: string) => toast.error(m);

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      {snap.offline && (
        <div className="flex items-center gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
          <WifiOff className="h-4 w-4" /> 与中台连接中断，恢复后自动继续同步。
        </div>
      )}
      {snap.lastError && !snap.offline && (
        <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
          <TriangleAlert className="h-4 w-4" /> {snap.lastError}
        </div>
      )}
      {snap.configAvailable && (
        <div className="flex items-center justify-between rounded-md border border-primary/30 bg-primary/5 p-3 text-sm">
          <span>有新配置可用{snap.syncEnabled && snap.initialApplyConfirmed ? "，正在同步…" : ""}</span>
          {snap.initialApplyConfirmed && !snap.syncEnabled && (
            <Button size="sm" onClick={() => void run(() => api.daemon.applyNow(), err)}>
              <Play className="mr-1 h-3 w-3" /> 立即应用
            </Button>
          )}
        </div>
      )}

      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>配置同步</CardTitle>
          <div className="flex items-center gap-3">
            <span className="text-xs text-muted-foreground">上次同步 {relativeTime(snap.lastPollAt)}</span>
            <Button
              size="sm"
              variant="outline"
              disabled={!snap.initialApplyConfirmed}
              onClick={() => void run(() => api.daemon.applyNow(), err)}
            >
              <RefreshCw className="mr-1 h-3 w-3" /> 立即应用
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-sm font-medium">自动同步</div>
              <div className="text-xs text-muted-foreground">关闭后仅提示新配置，不自动写入本机</div>
            </div>
            <Switch
              checked={snap.syncEnabled}
              onCheckedChange={(v) => void run(() => api.daemon.setSync(v), err)}
            />
          </div>
          <Separator />
          <div className="flex items-center justify-between text-sm">
            <span>基础配置（组织基线 · 恒生效）</span>
            {snap.basePending ? (
              <Badge variant="destructive">组织基础配置未就绪</Badge>
            ) : snap.baseDisabled ? (
              <Badge variant="outline">已暂停下发</Badge>
            ) : snap.lastApply.base ? (
              <Badge variant="secondary">已应用 · {snap.lastApply.base.checksum.slice(0, 8)}</Badge>
            ) : (
              <Badge variant="outline">待应用</Badge>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>配置集</CardTitle></CardHeader>
        <CardContent>
          {snap.bindings.length === 0 ? (
            <p className="text-sm text-muted-foreground">尚未启用任何配置集。前往「配置」页启用。</p>
          ) : (
            <div className="space-y-2">
              {snap.bindings.map((b) => {
                const st = profileStatusOf(snap, b.profileId);
                return (
                  <div key={b.profileId} className="flex items-center justify-between rounded-md border p-3">
                    <div>
                      <div className="text-sm font-medium">{b.name}</div>
                      <div className="text-xs text-muted-foreground">
                        {b.slug} · {folderCountOf(snap, b.profileId)} 个文件夹
                      </div>
                    </div>
                    <Badge variant={statusVariant[st.kind]}>{st.label}</Badge>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="flex items-center gap-2"><Megaphone className="h-4 w-4" /> 公告</CardTitle></CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">公告功能待中台就绪。</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>事件时间线</CardTitle></CardHeader>
        <CardContent>
          {timeline.length === 0 ? (
            <p className="text-sm text-muted-foreground">暂无事件。</p>
          ) : (
            <ul className="space-y-2">
              {timeline.map((ev) => (
                <li key={ev.id} className="flex items-start gap-3 text-sm">
                  <span className="w-32 shrink-0 text-xs text-muted-foreground">{new Date(ev.at).toLocaleTimeString("zh-CN")}</span>
                  <span className={ev.kind === "error" ? "text-destructive" : ""}>
                    {ev.title}
                    {ev.detail && <span className="ml-2 text-xs text-muted-foreground">{ev.detail}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
```

> `useToast` 的实际导出名以 mock 现有 `components/toast.tsx` 为准（若是 `toast()` 单例函数则相应替换 `toast.error(m)` 调用形态）。

- [ ] **Step 4: typecheck + 全测**

Run: `npm run typecheck && npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/renderer/src/pages/home.tsx src/renderer/src/pages/home-selectors.ts src/renderer/src/pages/home-selectors.test.ts
git commit -m "feat(shell): 首页——同步状态卡/配置集状态列表/公告占位/事件时间线"
```
