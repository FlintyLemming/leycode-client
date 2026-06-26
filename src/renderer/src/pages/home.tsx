import { Bell, Boxes, RefreshCw, Radio, ShieldAlert } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { StatusBadge } from "@/components/ui/status-badge";
import { Mono } from "@/components/ui/mono";
import { Separator } from "@/components/ui/separator";
import { useClientStore } from "@/store/client-store";
import { computeAlignment, hasUnreadCritical } from "@/data/selectors";
import { formatDateTime, timeAgo, cn } from "@/lib/utils";

export function HomePage() {
  const { state, dispatch } = useClientStore();
  const alignment = computeAlignment(state);
  const unreadCritical = hasUnreadCritical(state);
  const { daemon, syncEvents, announcements, modelHealth, activeProfile } = state;

  const alignmentTone =
    alignment.kind === "aligned" ? "green" : alignment.kind === "behind" ? "amber" : "red";
  const alignmentText =
    alignment.kind === "aligned"
      ? "已对齐"
      : alignment.kind === "behind"
        ? `落后 ${alignment.by} 版`
        : "漂移";

  return (
    <div className="space-y-6">
      {/* ① 配置下发状态 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <RefreshCw className="h-4 w-4" /> 配置下发状态
          </CardTitle>
          <CardDescription>本机当前应用版本与中台最新版本的关系</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <Stat label="应用 revision" value={`r${daemon.appliedRevision}`} />
            <Stat label="中台最新" value={`r${daemon.latestRemoteRevision}`} />
            <Stat label="上次同步" value={timeAgo(daemon.lastSyncAt)} />
            <div className="space-y-1">
              <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">对齐状态</p>
              <Badge variant={alignmentTone} dot>{alignmentText}</Badge>
            </div>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>checksum：</span>
            <Mono>{activeProfile.checksum}</Mono>
          </div>
          <Button size="sm" onClick={() => dispatch({ type: "syncNow" })}>
            <RefreshCw className="h-4 w-4" /> 立即同步
          </Button>

          <Separator />
          <div className="space-y-2">
            <p className="text-sm font-medium text-foreground">近 24h 同步事件</p>
            <ul className="space-y-1.5">
              {syncEvents.slice(0, 6).map((e) => (
                <li key={e.id} className="flex items-center gap-3 text-sm">
                  <StatusBadge status={e.action} dot={false} />
                  <StatusBadge status={e.result} dot={false} />
                  <span className="flex-1 truncate text-muted-foreground">{e.detail}</span>
                  <span className="text-xs text-muted-foreground tnum">{timeAgo(e.createdAt)}</span>
                </li>
              ))}
            </ul>
          </div>
        </CardContent>
      </Card>

      {/* ② 当前活跃公告 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Bell className="h-4 w-4" /> 当前活跃公告
            {unreadCritical && <Badge variant="red" dot>未读紧急</Badge>}
          </CardTitle>
          <CardDescription>未过期且匹配本设备的公告，critical 置顶</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Button size="sm" variant="secondary" onClick={() => dispatch({ type: "injectCritical" })}>
            <ShieldAlert className="h-4 w-4" /> 模拟收到 critical 公告
          </Button>
          <ul className="space-y-2">
            {[...announcements]
              .sort((a, b) => (a.level === "critical" ? -1 : 0) - (b.level === "critical" ? -1 : 0))
              .map((a) => {
                const tone = a.level === "critical" ? "red" : a.level === "warn" ? "amber" : "blue";
                return (
                  <li key={a.id} className={cn(
                    "rounded-md border border-border bg-card p-3",
                    tone === "red" && "border-l-4 border-l-red-700",
                    tone === "amber" && "border-l-4 border-l-amber-600",
                    tone === "blue" && "border-l-4 border-l-blue-700",
                  )}>
                    <div className="flex items-center gap-2">
                      <StatusBadge status={a.level} dot />
                      <span className="text-sm font-medium text-foreground">{a.title}</span>
                      <span className="ml-auto text-xs text-muted-foreground">{formatDateTime(a.publishedAt)}</span>
                    </div>
                    <p className="mt-1 text-sm text-muted-foreground">{a.markdown}</p>
                  </li>
                );
              })}
          </ul>
        </CardContent>
      </Card>

      {/* ③ 模型可用状态 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Boxes className="h-4 w-4" /> 模型可用状态
          </CardTitle>
          <CardDescription>本机当前生效的别名 → 上游模型映射</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {modelHealth.map((m) => {
            return (
              <div key={m.alias} className="flex items-center gap-3 rounded-md border border-border p-3">
                <Radio className={cn("h-4 w-4", m.status === "online" ? "text-green-700" : m.status === "degraded" ? "text-amber-600" : "text-red-700")} />
                <div className="flex-1">
                  <div className="flex items-center gap-2">
                    <Mono>{m.alias}</Mono>
                    <span className="text-muted-foreground">→</span>
                    <Mono>{m.upstreamModel}</Mono>
                  </div>
                  {m.note && <p className="mt-0.5 text-xs text-muted-foreground">{m.note}</p>}
                </div>
                <StatusBadge status={m.status} dot />
              </div>
            );
          })}
        </CardContent>
      </Card>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold tracking-tight text-foreground tnum">{value}</p>
    </div>
  );
}
