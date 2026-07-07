import { useEffect, useState } from "react";
import { Copy, FolderOpen, Loader2, RefreshCw } from "lucide-react";
import type { DeviceGroupOption, LocalSettings } from "@shared/contract";
import { toast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useApp } from "@/store/app-store";

const errToast = (m: string) => toast({ variant: "error", title: m });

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
  const { api, boot, snapshot, refreshBootstrap, claudeCli, setClaudeInstallOpen } = useApp();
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
    }).catch((e: Error) => errToast(e.message));

  const openGroupDialog = () => {
    setGroupDialog(true);
    setPickedGroup(null);
    api.daemon.listGroups().then((r) => setGroups(r.groups)).catch((e: Error) => errToast(e.message));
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
          <Row label="Claude CLI" hint="WSL 内的 claude 命令">
            <span className="flex items-center gap-2 text-sm">
              {!boot?.wsl?.ok ? (
                <span>-</span>
              ) : !claudeCli || claudeCli.checking ? (
                <span className="flex items-center gap-1 text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" /> 检测中…
                </span>
              ) : claudeCli.error ? (
                <span className="text-destructive" title={claudeCli.error}>检测失败</span>
              ) : claudeCli.installed ? (
                <span title={claudeCli.path}>{claudeCli.version ? `v${claudeCli.version} · ` : ""}已安装</span>
              ) : (
                <>
                  <span className="text-muted-foreground">未安装</span>
                  <Button variant="outline" size="sm" onClick={() => setClaudeInstallOpen(true)}>安装…</Button>
                </>
              )}
              <button
                aria-label="重新检测 Claude CLI"
                disabled={!boot?.wsl?.ok || claudeCli?.checking}
                onClick={() => void api.claudeCli.recheck().catch((e: Error) => errToast(e.message))}
              >
                <RefreshCw className="h-3 w-3" />
              </button>
            </span>
          </Row>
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
            <Button variant="outline" size="sm" onClick={() => void api.system.openLogsDir("daemon").catch((e: Error) => errToast(e.message))}>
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
                void api.daemon.setGroup(pickedGroup!).catch((e: Error) => errToast(e.message));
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
              variant="error"
              onClick={() => {
                setConfirmLogout(false);
                void api.daemon.logout().catch((e: Error) => errToast(e.message));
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
