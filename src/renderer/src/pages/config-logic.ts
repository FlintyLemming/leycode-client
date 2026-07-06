import type { SnapProject } from "@shared/contract";

export function wizardReady(projects: SnapProject[], mapping: Record<string, string[]>): boolean {
  return projects.filter((p) => p.enabled).every((p) => (mapping[p.slug] ?? []).length > 0);
}

/** 一个文件夹全局至多归属一个（配置集 × 项目）（设计 §6.2）。返回冲突 key 或 null。 */
export function conflictOf(path: string, projectPaths: Record<string, string[]>, selfKey: string): string | null {
  for (const [key, paths] of Object.entries(projectPaths)) {
    if (key === selfKey) continue;
    if (paths.includes(path)) return key;
  }
  return null;
}
