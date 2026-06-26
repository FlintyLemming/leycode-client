import { useState, type ReactNode } from "react";
import { Boxes, FileEdit, RotateCcw, Save } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Separator } from "@/components/ui/separator";
import { Mono } from "@/components/ui/mono";
import { Badge } from "@/components/ui/badge";
import { StatusBadge } from "@/components/ui/status-badge";
import { useClientStore } from "@/store/client-store";
import { effectiveProfile, tempDiff } from "@/data/selectors";
import { formatDateTime } from "@/lib/utils";
import type { ProfileEditable, AliasMapping, DistributionProfile } from "@shared/types";

const POSSIBLE_TOOLS = ["WebSearch", "WebFetch", "Bash", "Read", "Edit", "Glob", "Grep"];

export function ConfigDefinePage() {
  const { state, dispatch } = useClientStore();
  const effective = effectiveProfile(state);
  const diff = tempDiff(state);
  const hasTemp = state.tempOverrides !== null;

  // 编辑态本地草稿
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<ProfileEditable>(() => extractEditable(effective));

  function startEdit() {
    setDraft(extractEditable(effective));
    setEditing(true);
  }
  function cancelEdit() {
    setEditing(false);
  }
  async function apply() {
    await dispatch({ type: "applyTemp", diff: draft });
    setEditing(false);
  }
  async function revert() {
    await dispatch({ type: "revertTemp" });
    setEditing(false);
  }

  return (
    <div className="space-y-6">
      {/* 概览 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Boxes className="h-4 w-4" /> 当前生效 Profile
            {hasTemp && <Badge variant="amber" dot>临时覆盖</Badge>}
          </CardTitle>
          <CardDescription>本机当前生效的配置概览；临时覆盖仅在内存，重启重置</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
            <KV label="revision" value={`r${effective.revision}`} />
            <KV label="状态" value={<StatusBadge status={effective.status} />} />
            <KV label="所属分组" value={`#${effective.groupId}`} />
            <KV label="发布时间" value={formatDateTime(effective.publishedAt)} />
            <KV label="checksum" value={<Mono>{effective.checksum.slice(0, 16)}…</Mono>} />
          </div>
        </CardContent>
      </Card>

      {/* 只读分组卡 */}
      {!editing && (
        <ReadonlyGroups effective={effective} />
      )}

      {/* 编辑态 / 操作 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileEdit className="h-4 w-4" /> 临时修改
          </CardTitle>
          <CardDescription>
            仅本机临时生效，不回写中台；临时 revision 会 +1，首页配置状态将刷新
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {!editing ? (
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={startEdit}><FileEdit className="h-4 w-4" /> 临时修改</Button>
              {hasTemp && (
                <Button size="sm" variant="secondary" onClick={revert}>
                  <RotateCcw className="h-4 w-4" /> 恢复到中台版本
                </Button>
              )}
              {hasTemp && (
                <div className="ml-auto text-xs text-muted-foreground">
                  已覆盖字段：
                  {Object.keys(diff).join("、") || "无"}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-5">
              {/* 模型别名 3 行 */}
              <div className="space-y-2">
                <Label>模型别名映射</Label>
                <div className="space-y-2">
                  {draft.models.aliases.map((al, i) => (
                    <div key={al.alias} className="grid grid-cols-3 gap-2">
                      <Input value={al.alias} readOnly className="font-mono text-xs" />
                      <Input
                        value={al.upstreamModel}
                        onChange={(e) => updateAlias(i, { upstreamModel: e.target.value })}
                        className="font-mono text-xs"
                      />
                      <Input
                        value={al.tier}
                        readOnly
                        className="font-mono text-xs"
                      />
                    </div>
                  ))}
                </div>
              </div>

              {/* defaults */}
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <Label htmlFor="anthropic-model">ANTHROPIC_MODEL</Label>
                  <Input
                    id="anthropic-model"
                    value={draft.models.defaults.ANTHROPIC_MODEL}
                    onChange={(e) =>
                      setDraft((d) => ({
                        ...d,
                        models: { ...d.models, defaults: { ...d.models.defaults, ANTHROPIC_MODEL: e.target.value } },
                      }))
                    }
                    className="font-mono text-xs"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="small-fast">ANTHROPIC_SMALL_FAST_MODEL</Label>
                  <Input
                    id="small-fast"
                    value={draft.models.defaults.ANTHROPIC_SMALL_FAST_MODEL}
                    onChange={(e) =>
                      setDraft((d) => ({
                        ...d,
                        models: { ...d.models, defaults: { ...d.models.defaults, ANTHROPIC_SMALL_FAST_MODEL: e.target.value } },
                      }))
                    }
                    className="font-mono text-xs"
                  />
                </div>
              </div>

              {/* systemPromptAppend */}
              <div className="space-y-1.5">
                <Label htmlFor="prompt">systemPromptAppend</Label>
                <Textarea
                  id="prompt"
                  rows={4}
                  value={draft.systemPromptAppend}
                  onChange={(e) => setDraft((d) => ({ ...d, systemPromptAppend: e.target.value }))}
                />
              </div>

              {/* disableNonessentialTraffic */}
              <div className="flex items-center justify-between rounded-md border border-border p-3">
                <div>
                  <Label>disableNonessentialTraffic</Label>
                  <p className="text-xs text-muted-foreground">关闭非必要遥测流量（claude managed-settings）</p>
                </div>
                <Switch
                  checked={draft.disableNonessentialTraffic}
                  onCheckedChange={(v) => setDraft((d) => ({ ...d, disableNonessentialTraffic: v }))}
                />
              </div>

              {/* disallowedTools 勾选 */}
              <div className="space-y-2">
                <Label>policy.disallowedTools</Label>
                <div className="flex flex-wrap gap-4">
                  {POSSIBLE_TOOLS.map((t) => (
                    <label key={t} className="flex items-center gap-2 text-sm">
                      <Checkbox
                        checked={draft.policy.disallowedTools.includes(t)}
                        onCheckedChange={(v) => toggleTool(t, Boolean(v))}
                      />
                      <Mono>{t}</Mono>
                    </label>
                  ))}
                </div>
              </div>

              <Separator />
              <div className="flex items-center gap-2">
                <Button size="sm" onClick={apply}><Save className="h-4 w-4" /> 临时应用</Button>
                <Button size="sm" variant="secondary" onClick={cancelEdit}>取消</Button>
                <Button size="sm" variant="ghost" onClick={revert} disabled={!hasTemp}>
                  <RotateCcw className="h-4 w-4" /> 恢复到中台版本
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );

  function updateAlias(i: number, patch: Partial<AliasMapping>) {
    setDraft((d) => ({
      ...d,
      models: {
        ...d.models,
        aliases: d.models.aliases.map((a, idx) => (idx === i ? { ...a, ...patch } : a)),
      },
    }));
  }

  function toggleTool(tool: string, on: boolean) {
    setDraft((d) => ({
      ...d,
      policy: {
        ...d.policy,
        disallowedTools: on
          ? [...d.policy.disallowedTools, tool]
          : d.policy.disallowedTools.filter((t) => t !== tool),
      },
    }));
  }
}

function extractEditable(p: DistributionProfile): ProfileEditable {
  return {
    models: {
      aliases: p.models.aliases.map((a) => ({ ...a })),
      defaults: { ...p.models.defaults },
    },
    systemPromptAppend: p.systemPromptAppend,
    disableNonessentialTraffic: p.agents.claude?.managedSettings.disableNonessentialTraffic ?? true,
    policy: {
      disallowedTools: [...p.policy.disallowedTools],
      permissionDeny: [...p.policy.permissionDeny],
    },
  };
}

function ReadonlyGroups({ effective }: { effective: DistributionProfile }) {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <Card>
        <CardHeader><CardTitle>env 注入</CardTitle></CardHeader>
        <CardContent className="space-y-1">
          {Object.entries(effective.env).map(([k, v]) => (
            <div key={k} className="flex items-center gap-2 text-xs">
              <Mono>{k}</Mono>
              <span className="text-muted-foreground">=</span>
              <Mono>{v}</Mono>
            </div>
          ))}
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>systemPromptAppend</CardTitle></CardHeader>
        <CardContent><p className="text-sm text-muted-foreground">{effective.systemPromptAppend}</p></CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>policy</CardTitle></CardHeader>
        <CardContent className="space-y-2">
          <div>
            <p className="text-xs font-medium text-muted-foreground">disallowedTools</p>
            <div className="mt-1 flex flex-wrap gap-1">
              {effective.policy.disallowedTools.map((t) => <Mono key={t}>{t}</Mono>)}
            </div>
          </div>
          <div>
            <p className="text-xs font-medium text-muted-foreground">permissionDeny</p>
            <div className="mt-1 flex flex-wrap gap-1">
              {effective.policy.permissionDeny.map((t) => <Mono key={t}>{t}</Mono>)}
            </div>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>Agent 物化目标</CardTitle></CardHeader>
        <CardContent className="space-y-1 text-xs text-muted-foreground">
          <div>claude → <Mono>managed-settings.json</Mono></div>
          <div>codex → <Mono>~/.codex/config.toml</Mono></div>
          <div>paseo → <Mono>~/.paseo/config.json</Mono></div>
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
