import { useState } from "react";
import { ShieldAlert } from "lucide-react";
import { toast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useApp } from "@/store/app-store";

const errToast = (m: string) => toast({ variant: "error", title: m });

export function InitialApplyDialog() {
  const { api, snapshot } = useApp();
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
                .catch((e: Error) => errToast(e.message))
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
  if (!snapshot?.authInvalid) return null;
  return (
    <div className="flex items-center justify-between gap-2 border-b border-destructive/40 bg-destructive/10 px-6 py-2 text-sm">
      <span className="flex items-center gap-2 text-destructive">
        <ShieldAlert className="h-4 w-4" /> 设备访问被拒绝（可能已被移出分组），需要重新登录。
      </span>
      <Button size="sm" variant="error" onClick={() => void api!.daemon.logout().catch((e: Error) => errToast(e.message))}>
        重新登录
      </Button>
    </div>
  );
}
