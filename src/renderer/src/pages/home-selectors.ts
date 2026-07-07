import type { ClaudeCliStatus, DaemonSnapshot, SnapAnnouncement } from "@shared/contract";

export interface ProfileStatus {
  kind: "applied" | "awaiting" | "partial" | "failed" | "mapping";
  label: string;
}

export function profileStatusOf(snap: DaemonSnapshot, profileId: number): ProfileStatus {
  const key = String(profileId);
  if (Object.keys(snap.failedFolders).some((k) => k.startsWith(`${key}:`))) {
    return { kind: "failed", label: "应用失败" };
  }
  if (snap.mappingInProgress.includes(profileId)) {
    return { kind: "mapping", label: "待完成文件夹映射" };
  }
  if ((snap.pendingScopes[key] ?? []).length > 0) {
    return { kind: "partial", label: "部分项目待选文件夹" };
  }
  if (snap.lastApply.groups[key]) {
    return { kind: "applied", label: "已应用" };
  }
  return { kind: "awaiting", label: "待应用" };
}

export function folderCountOf(snap: DaemonSnapshot, profileId: number): number {
  return Object.entries(snap.projectPaths)
    .filter(([k]) => k.startsWith(`${profileId}:`))
    .reduce((n, [, paths]) => n + paths.length, 0);
}

/** critical 置顶，级内按发布时间倒序。 */
export function sortAnnouncements(list: SnapAnnouncement[]): SnapAnnouncement[] {
  const rank: Record<SnapAnnouncement["level"], number> = { critical: 0, warn: 1, info: 2 };
  return [...list].sort(
    (a, b) => rank[a.level] - rank[b.level] || b.publishedAt.localeCompare(a.publishedAt),
  );
}

/** 首页 Claude CLI 提示卡显隐：未安装才提示；检测失败不在首页打扰（设置页可见）。 */
export function showClaudeCliCard(st: ClaudeCliStatus | null): boolean {
  return !!st && !st.checking && !st.installed && !st.error;
}

export function relativeTime(iso: string): string {
  if (!iso) return "从未";
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins <= 0) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `${hours} 小时前` : new Date(iso).toLocaleString("zh-CN");
}
