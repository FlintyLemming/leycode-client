import { useState, type ReactNode } from "react";
import { Cog, Info, Save } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Mono } from "@/components/ui/mono";
import { useClientStore } from "@/store/client-store";
import type { ClientSettings, NotifyLevel } from "@shared/types";

export function SettingsPage() {
  const { state, dispatch } = useClientStore();
  const [s, setS] = useState<ClientSettings>(state.settings);
  const dirty = JSON.stringify(s) !== JSON.stringify(state.settings);

  function update<K extends keyof ClientSettings>(k: K, v: ClientSettings[K]) {
    setS((prev) => ({ ...prev, [k]: v }));
  }

  return (
    <div className="space-y-6">
      {/* 本机设置表单 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Cog className="h-4 w-4" /> 本机设置</CardTitle>
          <CardDescription>mock 阶段仅内存，重启重置</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="flex items-center justify-between rounded-md border border-border p-3">
            <div><Label>开机自启</Label><p className="text-xs text-muted-foreground">系统登录时自动启动</p></div>
            <Switch checked={s.autostart} onCheckedChange={(v) => update("autostart", v)} />
          </div>

          <div className="flex items-center justify-between rounded-md border border-border p-3">
            <div><Label>托盘常驻</Label><p className="text-xs text-muted-foreground">关闭后窗口直接退出而非最小化</p></div>
            <Switch checked={s.trayResident} onCheckedChange={(v) => update("trayResident", v)} />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label>关闭窗口行为</Label>
              <Select value={s.closeBehavior} onValueChange={(v) => update("closeBehavior", v as ClientSettings["closeBehavior"])}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="minimize-to-tray">最小化到托盘</SelectItem>
                  <SelectItem value="quit">退出</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="interval">同步周期（秒）</Label>
              <Input
                id="interval"
                type="number"
                min={30}
                value={s.syncIntervalSec}
                onChange={(e) => update("syncIntervalSec", Number(e.target.value))}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>通知级别</Label>
            <Select value={s.notifyLevel} onValueChange={(v) => update("notifyLevel", v as NotifyLevel)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部</SelectItem>
                <SelectItem value="warn-critical">仅 warn + critical</SelectItem>
                <SelectItem value="silent">静默</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center gap-2">
            <Button size="sm" disabled={!dirty} onClick={() => dispatch({ type: "saveSettings", settings: s })}>
              <Save className="h-4 w-4" /> 保存
            </Button>
            {dirty && <span className="text-xs text-muted-foreground">有未保存改动</span>}
          </div>
        </CardContent>
      </Card>

      {/* 关于 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Info className="h-4 w-4" /> 关于</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
            <KV label="应用名" value="Leycode Companion" />
            <KV label="版本" value="0.1.0 (mock)" />
            <KV label="设备 ID" value={<Mono>{state.device.deviceId}</Mono>} />
            <KV label="主机名" value={state.device.hostname} />
            <KV label="操作系统" value={state.device.os} />
            <KV label="所属分组" value={`#${state.device.groupId}`} />
            <KV label="conduitd 状态" value={`${state.daemon.status} · r${state.daemon.appliedRevision}`} />
            <KV label="网关端点" value={<Mono>https://api.leycode.com</Mono>} />
          </div>
          <Separator className="my-4" />
          <p className="text-xs text-muted-foreground">
            Electron / Chromium / Node 版本：实际由 main 进程读取，mock 阶段可后续经 IPC 注入展示。
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

function KV({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{label}</p>
      <div className="text-sm font-medium text-foreground">{value}</div>
    </div>
  );
}
