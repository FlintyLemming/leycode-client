import { useCallback, useEffect, useState } from "react";
import { TriangleAlert } from "lucide-react";
import type { DeviceProfileOption } from "@shared/contract";
import { toast } from "@/components/toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { useApp } from "@/store/app-store";
import { conflictOf } from "./config-logic";
import { EnableWizard, FolderListEditor } from "./config-wizard";

const errToast = (m: string) => toast({ variant: "error", title: m });

export default function ConfigPage() {
  const { api, snapshot } = useApp();
  const [profiles, setProfiles] = useState<DeviceProfileOption[]>([]);
  const [wizardFor, setWizardFor] = useState<DeviceProfileOption | null>(null);
  const [disableFor, setDisableFor] = useState<DeviceProfileOption | null>(null);

  const refresh = useCallback(() => {
    api?.daemon.listProfiles()
      .then((r) => setProfiles(r.profiles))
      .catch((e: Error) => errToast(e.message));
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
          <Badge variant="red">未就绪</Badge>
        ) : snap.lastApply.base ? (
          <Badge variant="green">已应用</Badge>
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
                        {isPending && <Badge variant="amber">待选文件夹</Badge>}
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
                            errToast("每个启用项目必须保留至少 1 个文件夹");
                            return;
                          }
                          void api.daemon.setProjectPaths(p.id, pr.slug, next).catch((e: Error) => errToast(e.message));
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
              variant="error"
              onClick={() => {
                const id = disableFor!.id;
                setDisableFor(null);
                void api.daemon.disableBinding(id).then(refresh).catch((e: Error) => errToast(e.message));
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
