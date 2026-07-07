import { Megaphone, Play, RefreshCw, Terminal, TriangleAlert, WifiOff } from "lucide-react";
import { toast } from "@/components/toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { useAction, useApp } from "@/store/app-store";
import { folderCountOf, profileStatusOf, relativeTime, showClaudeCliCard, sortAnnouncements } from "./home-selectors";

const statusVariant: Record<string, "green" | "outline" | "amber" | "blue" | "red"> = {
  applied: "green",
  awaiting: "outline",
  partial: "amber",
  mapping: "blue",
  failed: "red",
};

const levelMeta: Record<string, { label: string; tone: "red" | "amber" | "blue"; border: string }> = {
  critical: { label: "紧急", tone: "red", border: "border-l-red-500" },
  warn: { label: "提醒", tone: "amber", border: "border-l-amber-500" },
  info: { label: "通知", tone: "blue", border: "border-l-blue-500" },
};

export default function HomePage() {
  const { api, snapshot, timeline, claudeCli, setClaudeInstallOpen } = useApp();
  const run = useAction();
  if (!api || !snapshot) return null;
  const snap = snapshot;
  const err = (m: string) => toast({ variant: "error", title: m });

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
      {showClaudeCliCard(claudeCli) && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
          <span className="flex items-center gap-2">
            <Terminal className="h-4 w-4" /> 未检测到 Claude CLI——Claude Code 需要它在 WSL 内运行。
          </span>
          <Button size="sm" onClick={() => setClaudeInstallOpen(true)}>安装…</Button>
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
              <Badge variant="red">组织基础配置未就绪</Badge>
            ) : snap.baseDisabled ? (
              <Badge variant="outline">已暂停下发</Badge>
            ) : snap.lastApply.base ? (
              <Badge variant="green">已应用 · {snap.lastApply.base.checksum.slice(0, 8)}</Badge>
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
          {snap.announcements.length === 0 ? (
            <p className="text-sm text-muted-foreground">暂无公告。</p>
          ) : (
            <div className="space-y-2">
              {sortAnnouncements(snap.announcements).map((a) => {
                const meta = levelMeta[a.level] ?? levelMeta.info;
                return (
                  <div key={a.id} className={`space-y-1 rounded-md border border-l-4 p-3 ${meta.border}`}>
                    <div className="flex items-center gap-2">
                      <Badge variant={meta.tone} dot>{meta.label}</Badge>
                      <span className="text-sm font-medium">{a.title}</span>
                    </div>
                    <p className="whitespace-pre-wrap text-sm text-muted-foreground">{a.body}</p>
                    <p className="text-xs text-muted-foreground">
                      {new Date(a.publishedAt).toLocaleString("zh-CN")} 发布
                      {a.expiresAt ? ` · ${new Date(a.expiresAt).toLocaleString("zh-CN")} 过期` : ""}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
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
