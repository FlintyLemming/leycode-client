import type {
  ClientState,
  ProfileEditable,
  DistributionProfile,
} from "@shared/types";
import { computeAlignment, hasUnreadCritical } from "@shared/selectors";

export { computeAlignment, hasUnreadCritical };

/** base ∪ tempOverrides 合并出当前生效 profile（仅对可编辑字段） */
export function effectiveProfile(s: ClientState): DistributionProfile {
  const base = s.activeProfile;
  const ov = s.tempOverrides;
  if (!ov) return base;
  return {
    ...base,
    models: {
      aliases: ov.models?.aliases ?? base.models.aliases,
      defaults: ov.models?.defaults ?? base.models.defaults,
    },
    systemPromptAppend: ov.systemPromptAppend ?? base.systemPromptAppend,
    policy: {
      disallowedTools: ov.policy?.disallowedTools ?? base.policy.disallowedTools,
      permissionDeny: ov.policy?.permissionDeny ?? base.policy.permissionDeny,
    },
    agents: {
      ...base.agents,
      claude: base.agents.claude
        ? {
            managedSettings: {
              ...base.agents.claude.managedSettings,
              disableNonessentialTraffic:
                ov.disableNonessentialTraffic ??
                base.agents.claude.managedSettings.disableNonessentialTraffic,
            },
          }
        : base.agents.claude,
    },
  };
}

/** tempOverrides 与 base 的差异，供「恢复到中台版本」前预览 */
export function tempDiff(s: ClientState): Partial<Record<keyof ProfileEditable, "changed">> {
  const ov = s.tempOverrides;
  if (!ov) return {};
  const diff: Partial<Record<keyof ProfileEditable, "changed">> = {};
  const base = s.activeProfile;
  if (ov.models && (JSON.stringify(ov.models) !== JSON.stringify(base.models))) diff.models = "changed";
  if (ov.systemPromptAppend !== undefined && ov.systemPromptAppend !== base.systemPromptAppend)
    diff.systemPromptAppend = "changed";
  if (
    ov.disableNonessentialTraffic !== undefined &&
    base.agents.claude &&
    ov.disableNonessentialTraffic !== base.agents.claude.managedSettings.disableNonessentialTraffic
  )
    diff.disableNonessentialTraffic = "changed";
  if (ov.policy && JSON.stringify(ov.policy) !== JSON.stringify(base.policy)) diff.policy = "changed";
  return diff;
}
