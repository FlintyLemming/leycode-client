import { useState } from "react";
import { Loader2, MonitorX, RefreshCw, TriangleAlert } from "lucide-react";
import type { DeviceGroupOption, WslStatus } from "@shared/contract";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-screen items-center justify-center bg-background p-8">{children}</div>;
}

export function BootingGate() {
  return (
    <Shell>
      <div className="flex items-center gap-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> 正在初始化…
      </div>
    </Shell>
  );
}

export function NoBridgeGate() {
  return (
    <Shell>
      <Card className="max-w-md">
        <CardHeader><CardTitle>非 Electron 环境</CardTitle></CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          window.leycode 不可用——请通过 Leycode 客户端启动本界面（浏览器直开仅用于样式调试）。
        </CardContent>
      </Card>
    </Shell>
  );
}

export function WslMissingGate({ status, onRetry, onOpenLogs }: { status: WslStatus; onRetry: () => void; onOpenLogs: () => void }) {
  return (
    <Shell>
      <Card className="max-w-lg">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><MonitorX className="h-5 w-5" /> 未检测到可用的 WSL</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          <p className="text-destructive">{status.error}</p>
          <p className="text-muted-foreground">
            Leycode 客户端需要 Windows + WSL2（Claude Code 运行在 WSL 中）。请在管理员 PowerShell 执行
            <code className="mx-1 rounded bg-muted px-1">wsl --install</code> 并重启后重试。
          </p>
          <div className="flex gap-2">
            <Button onClick={onRetry}><RefreshCw className="mr-1 h-4 w-4" /> 重新检测</Button>
            <Button variant="outline" onClick={onOpenLogs}>打开日志目录</Button>
          </div>
        </CardContent>
      </Card>
    </Shell>
  );
}

export function DaemonDownGate({ onOpenLogs }: { onOpenLogs: () => void }) {
  return (
    <Shell>
      <Card className="max-w-lg">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-destructive">
            <TriangleAlert className="h-5 w-5" /> 后台进程（daemon）无法启动
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm text-muted-foreground">
          <p>连续多次拉起失败。请查看 WSL 侧日志（~/.leycode/logs/）后反馈。</p>
          <Button variant="outline" onClick={onOpenLogs}>打开 daemon 日志目录</Button>
        </CardContent>
      </Card>
    </Shell>
  );
}

export function LoginGate({
  hubUrl, error, busy, onChangeHubUrl, onLogin,
}: { hubUrl: string; error: string; busy: boolean; onChangeHubUrl: (v: string) => void; onLogin: () => void }) {
  const [editing, setEditing] = useState(false);
  return (
    <Shell>
      <Card className="w-[420px]">
        <CardHeader><CardTitle>Leycode 设备接入</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">登录后可选择归属组并同步 Claude Code 配置。</p>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <Button className="w-full" disabled={busy} onClick={onLogin}>
            {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null} 使用浏览器登录
          </Button>
          <div className="space-y-1">
            <button className="text-xs text-muted-foreground underline" onClick={() => setEditing((v) => !v)}>
              中台地址：{hubUrl}
            </button>
            {editing && (
              <div className="space-y-1">
                <Label htmlFor="hub">中台地址</Label>
                <Input id="hub" value={hubUrl} onChange={(e) => onChangeHubUrl(e.target.value)} placeholder="https://leycode.example.com" />
              </div>
            )}
          </div>
        </CardContent>
      </Card>
    </Shell>
  );
}

export function WaitingBrowserGate({ onCancel }: { onCancel: () => void }) {
  return (
    <Shell>
      <Card className="w-[420px]">
        <CardContent className="space-y-4 pt-6 text-center">
          <Loader2 className="mx-auto h-6 w-6 animate-spin text-muted-foreground" />
          <p className="text-sm">已打开系统浏览器，请在浏览器中完成登录与授权…</p>
          <Button variant="outline" onClick={onCancel}>取消</Button>
        </CardContent>
      </Card>
    </Shell>
  );
}

export function SelectGroupGate({
  groups, onChoose, onCancel,
}: { groups: DeviceGroupOption[]; onChoose: (id: number) => void; onCancel: () => void }) {
  const [picked, setPicked] = useState<number | null>(null);
  return (
    <Shell>
      <Card className="w-[460px]">
        <CardHeader><CardTitle>选择本机的归属组</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            {groups.map((g) => (
              <label key={g.id} className="flex cursor-pointer items-center gap-3 rounded-md border p-3 hover:bg-muted">
                <input type="radio" name="group" checked={picked === g.id} onChange={() => setPicked(g.id)} />
                <span className="flex-1">
                  <span className="font-medium">{g.name}</span>
                  <span className="ml-2 text-xs text-muted-foreground">{g.slug}{g.role ? ` · 你的角色: ${g.role}` : ""}</span>
                </span>
              </label>
            ))}
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onCancel}>取消</Button>
            <Button disabled={picked === null} onClick={() => picked !== null && onChoose(picked)}>确定</Button>
          </div>
        </CardContent>
      </Card>
    </Shell>
  );
}

export function RegisteringGate() {
  return (
    <Shell>
      <div className="flex items-center gap-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> 正在登记设备…
      </div>
    </Shell>
  );
}
