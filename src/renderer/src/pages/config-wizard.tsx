import { useEffect, useState } from "react";
import { FolderPlus, Loader2, TriangleAlert, X } from "lucide-react";
import type { EnableBindingResult } from "@shared/contract";
import { toast } from "@/components/toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useApp } from "@/store/app-store";
import { conflictOf, wizardReady } from "./config-logic";

const errToast = (m: string) => toast({ variant: "error", title: m });

/** 文件夹列表编辑器：选择器（Windows → WSL 转换）+ 手输 WSL 路径。 */
export function FolderListEditor({
  paths, onChange, checkConflict,
}: { paths: string[]; onChange: (next: string[]) => void; checkConflict: (p: string) => string | null }) {
  const { api } = useApp();
  const [manual, setManual] = useState("");

  const add = (p: string) => {
    const path = p.trim();
    if (!path) return;
    if (!path.startsWith("/")) {
      errToast("请输入 WSL 侧绝对路径（/home/... 或 /mnt/...）");
      return;
    }
    if (paths.includes(path)) return;
    const conflict = checkConflict(path);
    if (conflict) {
      errToast(`该文件夹已归属其他配置集×项目（${conflict}）`);
      return;
    }
    onChange([...paths, path]);
    setManual("");
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1">
        {paths.map((p) => (
          <Badge key={p} variant="neutral" className="gap-1 font-mono text-xs">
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
              .catch((e: Error) => errToast(e.message))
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
  const [info, setInfo] = useState<EnableBindingResult | null>(null);
  const [mapping, setMapping] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api!.daemon.enableBinding(profileId)
      .then(setInfo)
      .catch((e: Error) => {
        errToast(e.message);
        onDone();
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileId]);

  const cancel = () => {
    void api!.daemon.cancelBinding(profileId).catch((e: Error) => errToast(e.message));
    onDone();
  };

  const submit = () => {
    setBusy(true);
    api!.daemon.commitBindingPaths(profileId, mapping)
      .then(onDone)
      .catch((e: Error) => errToast(e.message))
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
