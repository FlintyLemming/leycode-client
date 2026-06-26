import type { Alignment, ClientState } from "./types";

export function computeAlignment(s: ClientState): Alignment {
  const { appliedRevision, latestRemoteRevision } = s.daemon;
  if (appliedRevision < latestRemoteRevision) {
    return { kind: "behind", by: latestRemoteRevision - appliedRevision };
  }
  if (appliedRevision > latestRemoteRevision) {
    // 本机 checksum 与期望不符的漂移态：mock 用 revision 超前来演示
    return { kind: "drift" };
  }
  return { kind: "aligned" };
}

export function hasUnreadCritical(s: ClientState): boolean {
  return s.announcements.some((a) => a.level === "critical");
}
