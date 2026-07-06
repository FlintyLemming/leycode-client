# Leycode Electron 壳 Plan · Part 6/6 — Task S10–S13（配置/设置/打包/README）

> 本文件是该实现计划的一部分。全局约束、契约附录与任务索引见 [00-overview.md](00-overview.md)——执行任何任务前先读它。任务按编号顺序执行。

### Task S10: 配置页（配置集列表、启用向导、项目 × 文件夹映射）

**Files:**
- Modify(重写): `src/renderer/src/pages/config.tsx`
- Create: `src/renderer/src/pages/config-wizard.tsx`
- Create: `src/renderer/src/pages/config-logic.ts`
- Test: `src/renderer/src/pages/config-logic.test.ts`

**Interfaces:**
- Produces:
  - `config-logic.ts`：`wizardReady(projects: SnapProject[], mapping: Record<string, string[]>): boolean`（全部 enabled 项目 ≥1 文件夹）、`conflictOf(path: string, projectPaths: Record<string, string[]>, selfKey: string): string | null`（返回冲突的 `pid:slug` key；含本地向导内去重由组件层做）
- 交互（设计 §9.3）：
  - 卡片列表 = `daemon.listProfiles()`（进页与每次操作后刷新），每卡：名称/slug/更新时间/启用 Switch（**不显版本号**）。`distributionEnabled=false` 显示「已暂停下发」徽章。
  - 开启 Switch → 打开启用向导（`config-wizard.tsx`）：`enableBinding` 取项目清单 →（单项目折叠为一步）每个 enabled 项目一个文件夹列表编辑器（「添加文件夹」→ `system.pickFolder()`（Windows 目录选择器 → 自动转 WSL 路径）或手输 WSL 路径）→ 全部项目 ≥1 且无冲突才可「启用」→ `commitBindingPaths`；「取消」→ `cancelBinding`（回滚绑定）。`distributionPaused=true` 时向导显示警示并允许直接提交空映射（项目清单待恢复下发后出现）。
  - 已启用卡展开：项目 × 文件夹映射表——每行项目名 + 文件夹 chips（可删，删至 1 个时禁删）+「添加文件夹」（`setProjectPaths`）；pending 项目标橙 +「选择文件夹」；失败文件夹（failedFolders key `<pid>:<slug>|<root>`）标红并显示错误。
  - 关闭 Switch（停用）→ 确认框：**「停用不会清理已写入的文件，旧配置将继续被 Claude Code 加载，直到被新配置覆盖或手动删除。」** → `disableBinding`。
  - 页顶只读行：基础配置（组织基线 · 恒生效）状态。
- Consumes: S7 store/useAction、S2 contract、ui 组件（Dialog/Input/Badge/Switch/Button/Card）。

- [ ] **Step 1: 写 config-logic 失败测试**

`src/renderer/src/pages/config-logic.test.ts`：

```ts
import { describe, expect, it } from "vitest";
import type { SnapProject } from "@shared/contract";
import { conflictOf, wizardReady } from "./config-logic";

const p = (slug: string, enabled = true): SnapProject => ({ slug, name: slug, targetHint: "", enabled });

describe("wizardReady", () => {
  it("全部 enabled 项目 ≥1 文件夹才就绪", () => {
    expect(wizardReady([p("a"), p("b")], { a: ["/r/a"] })).toBe(false);
    expect(wizardReady([p("a"), p("b")], { a: ["/r/a"], b: ["/r/b"] })).toBe(true);
  });
  it("disabled 项目不参与", () => {
    expect(wizardReady([p("a"), p("off", false)], { a: ["/r/a"] })).toBe(true);
  });
  it("零项目（暂停下发）也可就绪", () => {
    expect(wizardReady([], {})).toBe(true);
  });
});

describe("conflictOf", () => {
  const existing = { "11:a": ["/r/a"], "12:x": ["/r/x"] };
  it("与其他配置集×项目冲突", () => {
    expect(conflictOf("/r/x", existing, "11:b")).toBe("12:x");
  });
  it("自身 key 不算冲突", () => {
    expect(conflictOf("/r/a", existing, "11:a")).toBeNull();
  });
  it("无冲突", () => {
    expect(conflictOf("/r/new", existing, "11:b")).toBeNull();
  });
});
```

Run: `npx vitest run src/renderer/src/pages/config-logic.test.ts` → FAIL

- [ ] **Step 2: 实现 config-logic.ts**

```ts
import type { SnapProject } from "@shared/contract";

export function wizardReady(projects: SnapProject[], mapping: Record<string, string[]>): boolean {
  return projects.filter((p) => p.enabled).every((p) => (mapping[p.slug] ?? []).length > 0);
}

/** 一个文件夹全局至多归属一个（配置集 × 项目）（设计 §6.2）。返回冲突 key 或 null。 */
export function conflictOf(path: string, projectPaths: Record<string, string[]>, selfKey: string): string | null {
  for (const [key, paths] of Object.entries(projectPaths)) {
    if (key === selfKey) continue;
    if (paths.includes(path)) return key;
  }
  return null;
}
```

Run: `npx vitest run src/renderer/src/pages/config-logic.test.ts` → PASS

- [ ] **Step 3: 实现 config-wizard.tsx（完整文件）**

```tsx
import { useEffect, useState } from "react";
import { FolderPlus, Loader2, TriangleAlert, X } from "lucide-react";
import type { EnableBindingResult } from "@shared/contract";
import { useToast } from "@/components/toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useApp } from "@/store/app-store";
import { conflictOf, wizardReady } from "./config-logic";

/** 文件夹列表编辑器：选择器（Windows → WSL 转换）+ 手输 WSL 路径。 */
export function FolderListEditor({
  paths, onChange, checkConflict,
}: { paths: string[]; onChange: (next: string[]) => void; checkConflict: (p: string) => string | null }) {
  const { api } = useApp();
  const toast = useToast();
  const [manual, setManual] = useState("");

  const add = (p: string) => {
    const path = p.trim();
    if (!path) return;
    if (!path.startsWith("/")) {
      toast.error("请输入 WSL 侧绝对路径（/home/... 或 /mnt/...）");
      return;
    }
    if (paths.includes(path)) return;
    const conflict = checkConflict(path);
    if (conflict) {
      toast.error(`该文件夹已归属其他配置集×项目（${conflict}）`);
      return;
    }
    onChange([...paths, path]);
    setManual("");
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1">
        {paths.map((p) => (
          <Badge key={p} variant="secondary" className="gap-1 font-mono text-xs">
            {p}
            <button onClick={() => onChange(paths.filter((x) => x !== p))} aria-label={`移除 ${p}`}>
              <X className="h-3 w-3" />
            </button>
          </Badge>
        ))}
        {paths.length === 0 && <span className="text-xs text-muted-foreground">未选择文件夹</span>}
      </div>
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void api!.system.pickFolder()
              .then((f) => f && add(f.wslPath))
              .catch((e: Error) => toast.error(e.message))
          }
        >
          <FolderPlus className="mr-1 h-3 w-3" /> 浏览…
        </Button>
        <Input
          className="h-8 font-mono text-xs"
          placeholder="/home/you/repo/project"
          value={manual}
          onChange={(e) => setManual(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add(manual)}
        />
        <Button size="sm" variant="ghost" onClick={() => add(manual)}>添加</Button>
      </div>
    </div>
  );
}

export function EnableWizard({ profileId, profileName, onDone }: { profileId: number; profileName: string; onDone: () => void }) {
  const { api, snapshot } = useApp();
  const toast = useToast();
  const [info, setInfo] = useState<EnableBindingResult | null>(null);
  const [mapping, setMapping] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api!.daemon.enableBinding(profileId)
      .then(setInfo)
      .catch((e: Error) => {
        toast.error(e.message);
        onDone();
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileId]);

  const cancel = () => {
    void api!.daemon.cancelBinding(profileId).catch((e: Error) => toast.error(e.message));
    onDone();
  };

  const submit = () => {
    setBusy(true);
    api!.daemon.commitBindingPaths(profileId, mapping)
      .then(onDone)
      .catch((e: Error) => toast.error(e.message))
      .finally(() => setBusy(false));
  };

  const enabledProjects = info?.projects.filter((p) => p.enabled) ?? [];
  const localDup = (slug: string) => (p: string) => {
    for (const [s, ps] of Object.entries(mapping)) {
      if (s !== slug && ps.includes(p)) return `${profileId}:${s}`;
    }
    return conflictOf(p, snapshot?.projectPaths ?? {}, `${profileId}:${slug}`);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && cancel()}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>启用配置集 · {profileName}</DialogTitle></DialogHeader>
        {!info ? (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> 正在获取项目清单…
          </div>
        ) : (
          <div className="space-y-4">
            {info.distributionPaused && (
              <p className="flex items-center gap-2 text-sm text-amber-600">
                <TriangleAlert className="h-4 w-4" /> 该配置集已暂停下发，暂无法获取项目清单；恢复后可在卡片内补选文件夹。
              </p>
            )}
            {enabledProjects.map((p) => (
              <div key={p.slug} className="space-y-1 rounded-md border p-3">
                <div className="text-sm font-medium">
                  {p.name} <span className="text-xs text-muted-foreground">{p.slug}</span>
                  {p.targetHint && <span className="ml-2 text-xs text-muted-foreground">建议：{p.targetHint}</span>}
                </div>
                <FolderListEditor
                  paths={mapping[p.slug] ?? []}
                  onChange={(next) => setMapping((m) => ({ ...m, [p.slug]: next }))}
                  checkConflict={localDup(p.slug)}
                />
              </div>
            ))}
            <p className="text-xs text-muted-foreground">每个启用项目必须至少映射 1 个文件夹，可映射多个（同一配置写入多个 repo）。</p>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={cancel}>取消</Button>
          <Button disabled={!info || busy || !wizardReady(info?.projects ?? [], mapping)} onClick={submit}>
            {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />} 启用
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
```

- [ ] **Step 4: 实现 config.tsx（完整文件）**

```tsx
import { useCallback, useEffect, useState } from "react";
import { TriangleAlert } from "lucide-react";
import type { DeviceProfileOption } from "@shared/contract";
import { useToast } from "@/components/toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { useApp } from "@/store/app-store";
import { conflictOf } from "./config-logic";
import { EnableWizard, FolderListEditor } from "./config-wizard";

export default function ConfigPage() {
  const { api, snapshot } = useApp();
  const toast = useToast();
  const [profiles, setProfiles] = useState<DeviceProfileOption[]>([]);
  const [wizardFor, setWizardFor] = useState<DeviceProfileOption | null>(null);
  const [disableFor, setDisableFor] = useState<DeviceProfileOption | null>(null);

  const refresh = useCallback(() => {
    api?.daemon.listProfiles()
      .then((r) => setProfiles(r.profiles))
      .catch((e: Error) => toast.error(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);
  useEffect(() => {
    refresh();
  }, [refresh, snapshot?.bindings.length]);

  if (!api || !snapshot) return null;
  const snap = snapshot;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div className="flex items-center justify-between rounded-md border p-3 text-sm">
        <span>基础配置（组织基线 · 恒生效）</span>
        {snap.basePending ? (
          <Badge variant="destructive">未就绪</Badge>
        ) : snap.lastApply.base ? (
          <Badge variant="secondary">已应用</Badge>
        ) : (
          <Badge variant="outline">待应用</Badge>
        )}
      </div>

      {profiles.length === 0 && (
        <Card><CardContent className="pt-6 text-sm text-muted-foreground">本组暂无已发布的配置集。</CardContent></Card>
      )}

      {profiles.map((p) => {
        const bound = snap.bindings.some((b) => b.profileId === p.id);
        const projects = snap.profileProjects[String(p.id)] ?? [];
        const pending = new Set(snap.pendingScopes[String(p.id)] ?? []);
        return (
          <Card key={p.id}>
            <CardHeader className="flex flex-row items-center justify-between">
              <CardTitle className="text-base">
                {p.name}
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  {p.slug} · 更新于 {new Date(p.updatedAt).toLocaleString("zh-CN")}
                </span>
                {!p.distributionEnabled && <Badge className="ml-2" variant="outline">已暂停下发</Badge>}
              </CardTitle>
              <Switch
                checked={bound}
                onCheckedChange={(v) => (v ? setWizardFor(p) : setDisableFor(p))}
              />
            </CardHeader>
            {bound && (
              <CardContent className="space-y-3">
                {projects.filter((pr) => pr.enabled).map((pr) => {
                  const key = `${p.id}:${pr.slug}`;
                  const paths = snap.projectPaths[key] ?? [];
                  const isPending = pending.has(pr.slug);
                  const failures = Object.entries(snap.failedFolders).filter(([k]) => k.startsWith(`${p.id}:${pr.slug}|`));
                  return (
                    <div key={pr.slug} className={`space-y-1 rounded-md border p-3 ${isPending ? "border-amber-400" : ""}`}>
                      <div className="flex items-center justify-between text-sm font-medium">
                        <span>
                          {pr.name} <span className="text-xs font-normal text-muted-foreground">{pr.slug}</span>
                        </span>
                        {isPending && <Badge variant="default">待选文件夹</Badge>}
                      </div>
                      {failures.map(([k, msg]) => (
                        <p key={k} className="flex items-center gap-1 text-xs text-destructive">
                          <TriangleAlert className="h-3 w-3" /> {k.split("|")[1]}：{msg}
                        </p>
                      ))}
                      <FolderListEditor
                        paths={paths}
                        onChange={(next) => {
                          if (next.length === 0) {
                            toast.error("每个启用项目必须保留至少 1 个文件夹");
                            return;
                          }
                          void api.daemon.setProjectPaths(p.id, pr.slug, next).catch((e: Error) => toast.error(e.message));
                        }}
                        checkConflict={(path) => conflictOf(path, snap.projectPaths, key)}
                      />
                    </div>
                  );
                })}
                {projects.filter((pr) => pr.enabled).length === 0 && (
                  <p className="text-sm text-muted-foreground">该配置集暂无项目（或暂停下发中）。</p>
                )}
              </CardContent>
            )}
          </Card>
        );
      })}

      {wizardFor && (
        <EnableWizard
          profileId={wizardFor.id}
          profileName={wizardFor.name}
          onDone={() => {
            setWizardFor(null);
            refresh();
          }}
        />
      )}

      <Dialog open={disableFor !== null} onOpenChange={(o) => !o && setDisableFor(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>停用配置集 · {disableFor?.name}</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">
            停用不会清理已写入的文件：旧配置将继续被 Claude Code 加载，直到被新配置覆盖或手动删除。文件夹映射会保留，重新启用免重选。
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDisableFor(null)}>取消</Button>
            <Button
              variant="destructive"
              onClick={() => {
                const id = disableFor!.id;
                setDisableFor(null);
                void api.daemon.disableBinding(id).then(refresh).catch((e: Error) => toast.error(e.message));
              }}
            >
              停用
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
```

- [ ] **Step 5: typecheck + 全测**

Run: `npm run typecheck && npm test`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/renderer/src/pages/config.tsx src/renderer/src/pages/config-wizard.tsx src/renderer/src/pages/config-logic.ts src/renderer/src/pages/config-logic.test.ts
git commit -m "feat(shell): 配置页——启用向导（绑定→项目→文件夹三段式）与项目×文件夹映射维护"
```

---

### Task S11: 设置页 + 全局对话框（首次落盘确认 / 重登录）

**Files:**
- Modify(重写): `src/renderer/src/pages/settings.tsx`
- Create: `src/renderer/src/components/global-dialogs.tsx`
- Modify: `src/renderer/src/App.tsx`（MainShell 内挂载全局对话框）

**Interfaces:**
- Consumes: S7 store、S2 contract、ui 组件。
- 交互（设计 §9.4 / §7.2 / §十）：
  - 本机设置卡：开机自启（Switch → settings.set({autoLaunch})）、关窗行为（Select minimize/quit）、通知级别（Select all/important/silent）。
  - 账号卡：当前账号（displayName/email）+ 归属组；「切换归属组…」→ Dialog（`listGroups` radio）+ 确认文案 **「切换归属组将清空本机全部配置集启用（文件夹映射保留），确定？」** → `setGroup`；「退出登录」→ 确认 → `logout`。
  - 关于卡：客户端版本、daemon 版本与运行状态、设备 ID（可复制）、WSL 发行版、中台地址、「打开 Windows 日志」「打开 WSL 日志」。
  - `global-dialogs.tsx`：
    - **InitialApplyDialog**：`snapshot.loggedIn && !initialApplyConfirmed && configAvailable` 时弹出「应用初始配置？」（说明将写入 `~/.claude` 与项目目录）→ 确认 `confirmInitialApply()`；「稍后」关闭（下次 config_available 或重启再弹）。
    - **AuthInvalidBanner**：`snapshot.authInvalid` 时页顶红条「设备访问被拒绝（可能已被移出分组），需要重新登录」+「重新登录」按钮 → `daemon.logout()` 后回登录页（logout 使 loggedIn=false → 门控自动切换）。

- [ ] **Step 1: 实现 global-dialogs.tsx（完整文件）**

```tsx
import { useState } from "react";
import { ShieldAlert } from "lucide-react";
import { useToast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useApp } from "@/store/app-store";

export function InitialApplyDialog() {
  const { api, snapshot } = useApp();
  const toast = useToast();
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const show = !!snapshot && snapshot.loggedIn && !snapshot.initialApplyConfirmed && snapshot.configAvailable && !dismissed;
  if (!show) return null;
  return (
    <Dialog open onOpenChange={(o) => !o && setDismissed(true)}>
      <DialogContent>
        <DialogHeader><DialogTitle>应用初始配置？</DialogTitle></DialogHeader>
        <p className="text-sm text-muted-foreground">
          将把组织下发的配置写入 WSL 内 ~/.claude 与已映射的项目目录（被覆盖文件会保留 .bak 备份）。
          确认后按「自动同步」开关进入稳态同步。
        </p>
        <DialogFooter>
          <Button variant="outline" onClick={() => setDismissed(true)}>稍后</Button>
          <Button
            disabled={busy}
            onClick={() => {
              setBusy(true);
              api!.daemon.confirmInitialApply()
                .catch((e: Error) => toast.error(e.message))
                .finally(() => setBusy(false));
            }}
          >
            应用
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function AuthInvalidBanner() {
  const { api, snapshot } = useApp();
  const toast = useToast();
  if (!snapshot?.authInvalid) return null;
  return (
    <div className="flex items-center justify-between gap-2 border-b border-destructive/40 bg-destructive/10 px-6 py-2 text-sm">
      <span className="flex items-center gap-2 text-destructive">
        <ShieldAlert className="h-4 w-4" /> 设备访问被拒绝（可能已被移出分组），需要重新登录。
      </span>
      <Button size="sm" variant="destructive" onClick={() => void api!.daemon.logout().catch((e: Error) => toast.error(e.message))}>
        重新登录
      </Button>
    </div>
  );
}
```

App.tsx 的 `MainShell` 中：`<header …>` 之前插入 `<AuthInvalidBanner />`，`</main>` 之后插入 `<InitialApplyDialog />`（对应 import）。

- [ ] **Step 2: 重写 settings.tsx（完整文件）**

```tsx
import { useEffect, useState } from "react";
import { Copy, FolderOpen } from "lucide-react";
import type { DeviceGroupOption, LocalSettings } from "@shared/contract";
import { useToast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useApp } from "@/store/app-store";

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between py-1">
      <div>
        <Label className="text-sm">{label}</Label>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </div>
  );
}

export default function SettingsPage() {
  const { api, boot, snapshot, refreshBootstrap } = useApp();
  const toast = useToast();
  const [local, setLocal] = useState<LocalSettings | null>(boot?.settings ?? null);
  const [groupDialog, setGroupDialog] = useState(false);
  const [groups, setGroups] = useState<DeviceGroupOption[]>([]);
  const [pickedGroup, setPickedGroup] = useState<number | null>(null);
  const [confirmLogout, setConfirmLogout] = useState(false);

  useEffect(() => {
    api?.settings.get().then(setLocal);
  }, [api]);
  if (!api || !local) return null;

  const save = (patch: Partial<LocalSettings>) =>
    void api.settings.set(patch).then((next) => {
      setLocal(next);
      void refreshBootstrap();
    }).catch((e: Error) => toast.error(e.message));

  const openGroupDialog = () => {
    setGroupDialog(true);
    setPickedGroup(null);
    api.daemon.listGroups().then((r) => setGroups(r.groups)).catch((e: Error) => toast.error(e.message));
  };

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Card>
        <CardHeader><CardTitle>本机设置</CardTitle></CardHeader>
        <CardContent className="space-y-2">
          <Row label="开机自启" hint="仅拉起托盘与后台同步">
            <Switch checked={local.autoLaunch} onCheckedChange={(v) => save({ autoLaunch: v })} />
          </Row>
          <Row label="关闭窗口时">
            <Select value={local.closeBehavior} onValueChange={(v) => save({ closeBehavior: v as LocalSettings["closeBehavior"] })}>
              <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="minimize">最小化到托盘</SelectItem>
                <SelectItem value="quit">退出应用</SelectItem>
              </SelectContent>
            </Select>
          </Row>
          <Row label="通知级别">
            <Select value={local.notifyLevel} onValueChange={(v) => save({ notifyLevel: v as LocalSettings["notifyLevel"] })}>
              <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部</SelectItem>
                <SelectItem value="important">仅重要</SelectItem>
                <SelectItem value="silent">静默</SelectItem>
              </SelectContent>
            </Select>
          </Row>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>账号</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="text-sm">
            {snapshot?.account ? (
              <>
                <div className="font-medium">{snapshot.account.displayName}</div>
                <div className="text-xs text-muted-foreground">{snapshot.account.email} · 归属组：{snapshot.group?.name ?? "-"}</div>
              </>
            ) : (
              <span className="text-muted-foreground">未登录</span>
            )}
          </div>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={!snapshot?.loggedIn} onClick={openGroupDialog}>切换归属组…</Button>
            <Button variant="outline" size="sm" disabled={!snapshot?.loggedIn} onClick={() => setConfirmLogout(true)}>退出登录</Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>关于</CardTitle></CardHeader>
        <CardContent className="space-y-1 text-sm">
          <Row label="客户端版本"><span>{boot?.appVersion}</span></Row>
          <Row label="daemon"><span>{boot?.daemon.daemonVersion || "-"} · {boot?.daemon.running ? "运行中" : "未运行"}</span></Row>
          <Row label="设备 ID">
            <span className="flex items-center gap-1 font-mono text-xs">
              {snapshot?.deviceId || "-"}
              {snapshot?.deviceId && (
                <button onClick={() => void api.system.copyText(snapshot.deviceId)} aria-label="复制设备 ID">
                  <Copy className="h-3 w-3" />
                </button>
              )}
            </span>
          </Row>
          <Row label="WSL 发行版"><span>{boot?.wsl?.distro || "-"}</span></Row>
          <Row label="中台地址"><span className="font-mono text-xs">{local.hubUrl}</span></Row>
          <div className="flex gap-2 pt-2">
            <Button variant="outline" size="sm" onClick={() => void api.system.openLogsDir("main")}>
              <FolderOpen className="mr-1 h-3 w-3" /> Windows 日志
            </Button>
            <Button variant="outline" size="sm" onClick={() => void api.system.openLogsDir("daemon").catch((e: Error) => toast.error(e.message))}>
              <FolderOpen className="mr-1 h-3 w-3" /> WSL 日志
            </Button>
          </div>
        </CardContent>
      </Card>

      <Dialog open={groupDialog} onOpenChange={setGroupDialog}>
        <DialogContent>
          <DialogHeader><DialogTitle>切换归属组</DialogTitle></DialogHeader>
          <p className="text-sm text-destructive">切换归属组将清空本机全部配置集启用（文件夹映射保留）。</p>
          <div className="space-y-2">
            {groups.map((g) => (
              <label key={g.id} className="flex cursor-pointer items-center gap-3 rounded-md border p-2 text-sm hover:bg-muted">
                <input type="radio" name="sg" checked={pickedGroup === g.id} onChange={() => setPickedGroup(g.id)} />
                {g.name} <span className="text-xs text-muted-foreground">{g.slug}</span>
              </label>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setGroupDialog(false)}>取消</Button>
            <Button
              disabled={pickedGroup === null || pickedGroup === snapshot?.group?.id}
              onClick={() => {
                setGroupDialog(false);
                void api.daemon.setGroup(pickedGroup!).catch((e: Error) => toast.error(e.message));
              }}
            >
              确定切换
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={confirmLogout} onOpenChange={setConfirmLogout}>
        <DialogContent>
          <DialogHeader><DialogTitle>退出登录</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">将清除本机设备令牌并停止同步；已写入的配置文件保留。</p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmLogout(false)}>取消</Button>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirmLogout(false);
                void api.daemon.logout().catch((e: Error) => toast.error(e.message));
              }}
            >
              退出登录
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
```

- [ ] **Step 3: typecheck + 全测 + dev 冒烟**

Run: `npm run typecheck && npm test`
Expected: PASS

Run: `npm run dev` → 门控页正常（macOS 停在 WSL 引导页）。

- [ ] **Step 4: Commit**

```bash
git add src/renderer/src/pages/settings.tsx src/renderer/src/components/global-dialogs.tsx src/renderer/src/App.tsx
git commit -m "feat(shell): 设置页（本机/账号/关于/日志入口）+ 首次落盘确认与重登录横幅"
```

---

### Task S12: 打包链路（daemon 交叉编译 + electron-builder extraResources）

**Files:**
- Create: `scripts/build-daemon.mjs`
- Modify: `package.json`（scripts + build.extraResources + files 排除）

**Interfaces:**
- Produces: `npm run build:daemon` → `resources/daemon/leycode-daemon-linux-x64`；`npm run dist:win` 产出内含 daemon 的 portable exe。
- Consumes: daemon plan 全部完成（`daemon/` 可编译）。

- [ ] **Step 1: 写 build-daemon.mjs**

```js
// 交叉编译 daemon 进 resources/（electron-builder extraResources 携带）。
// 版本注入 package.json 的 version（与 wsl.ts 的部署版本比对一致）。
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";

const version = JSON.parse(readFileSync("package.json", "utf8")).version;
mkdirSync("resources/daemon", { recursive: true });
console.log(`[build-daemon] go build v${version} (linux/amd64, CGO off)`);
execFileSync(
  "go",
  [
    "build",
    "-trimpath",
    "-ldflags", `-s -w -X main.version=${version}`,
    "-o", "../resources/daemon/leycode-daemon-linux-x64",
    "./cmd/leycode-daemon",
  ],
  {
    cwd: "daemon",
    stdio: "inherit",
    env: { ...process.env, GOOS: "linux", GOARCH: "amd64", CGO_ENABLED: "0" },
  },
);
console.log("[build-daemon] done → resources/daemon/leycode-daemon-linux-x64");
```

- [ ] **Step 2: package.json 接线**

scripts 增改：

```jsonc
"build:daemon": "node scripts/build-daemon.mjs",
"dist:win": "npm run build:daemon && npm run build && electron-builder --win --x64",
"dist:win:dir": "npm run build:daemon && npm run build && electron-builder --win --x64 --dir"
```

build 节增改：

```jsonc
"files": [
  "out/**/*",
  "resources/icon.png",
  "resources/tray*.png",
  "!resources/daemon/**",
  "!**/node_modules/*/{CHANGELOG.md,README.md,readme.md,readme}"
],
"extraResources": [
  { "from": "resources/daemon/", "to": "daemon/" }
]
```

并在 `.gitignore` 增加一行 `resources/daemon/`（构建产物不入库）。

- [ ] **Step 3: 验证**

Run: `npm run build:daemon && file resources/daemon/leycode-daemon-linux-x64`
Expected: `ELF 64-bit LSB executable, x86-64, statically linked`

Run: `npm run dist:win:dir && ls "release/win-unpacked/resources/daemon/"`
Expected: 目录含 `leycode-daemon-linux-x64`；打包无报错。

- [ ] **Step 4: Commit**

```bash
git add scripts/build-daemon.mjs package.json .gitignore
git commit -m "build: daemon 交叉编译入 extraResources，dist:win 一键携带"
```

---

### Task S13: README 重写 + Windows 手测清单

**Files:**
- Modify(重写): `README.md`

**Interfaces:** 无代码；交付排障与验收文档。README 必含以下章节（按此结构写全，重点内容如下）：

- [ ] **Step 1: 重写 README.md**

```markdown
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
异常与生命周期：
- [ ] 断网：托盘悬停显示离线，不弹通知；恢复自动继续
- [ ] apply 失败（把项目文件夹改只读）：通知 + 配置页标红 + hub 审计 fail；恢复权限后「立即应用」成功
- [ ] 托盘退出：wsl 内 leycode-daemon 进程消失（EOF 或 3 秒 pkill）
- [ ] 关窗=最小化到托盘；设置改「退出」后关窗即退
- [ ] 开机自启开关生效（注册表 Run 项）
- [ ] 双开：第二实例聚焦已有窗口
```

- [ ] **Step 2: Commit**

```bash
git add README.md
git commit -m "docs: README 重写——架构/日志排障入口/探针/Windows 手测清单"
```
