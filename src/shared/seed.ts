import type {
  ClientState,
  DistributionProfile,
  ModelHealth,
  SyncEvent,
  Announcement,
} from "./types";

const T0 = "2026-06-25T08:30:00.000Z";
const iso = (offsetMin: number) =>
  new Date(new Date(T0).getTime() + offsetMin * 60_000).toISOString();

// 一份能讲完整故事的本机初始 profile（对齐 hub 的 profile 101 概念，略落后 1 版）
const baseProfile: DistributionProfile = {
  id: 101,
  clientId: 1,
  groupId: 3,
  revision: 41, // 落后中台最新 42 一版，演示「落后」
  status: "published",
  checksum: "sha256:1a2b3c4d5e6f7081920a2b4c6d8e0f2a4b6c8d0e2f4a6b8c0d2e4f6a8b0c2d4e",
  createdBy: "zhangsan@leycode.com",
  createdAt: iso(-4 * 24 * 60),
  publishedAt: iso(-4 * 24 * 60),
  schemaVersion: "1.0",
  issuedAt: iso(-4 * 24 * 60),
  auth: { mode: "keyless-proxy", anthropicAuthToken: null, tokenTtlSeconds: null },
  endpoint: {
    anthropicBaseUrl: "https://api.leycode.com",
    openaiBaseUrl: "https://api.leycode.com/v1",
  },
  env: {
    ANTHROPIC_BASE_URL: "https://api.leycode.com",
    API_TIMEOUT_MS: "600000",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  },
  models: {
    aliases: [
      { alias: "llm-prime", upstreamModel: "glm-5.1", tier: "prime" },
      { alias: "llm-lite", upstreamModel: "glm-4.7-flash", tier: "lite" },
      { alias: "llm-omni", upstreamModel: "qwen3.5-9b", tier: "omni" },
    ],
    defaults: { ANTHROPIC_MODEL: "llm-prime", ANTHROPIC_SMALL_FAST_MODEL: "llm-lite" },
  },
  agents: {
    claude: {
      managedSettings: {
        env: {
          ANTHROPIC_BASE_URL: "https://api.leycode.com",
          ANTHROPIC_MODEL: "llm-prime",
          ANTHROPIC_SMALL_FAST_MODEL: "llm-lite",
          API_TIMEOUT_MS: "600000",
        },
        permissions: {
          allow: ["Read", "Edit", "Bash", "Glob", "Grep"],
          deny: ["WebSearch", "WebFetch"],
        },
        model: "llm-prime",
        disableNonessentialTraffic: true,
      },
    },
    codex: {
      modelProvider: "leycode",
      modelProviders: {
        leycode: {
          name: "Leycode Gateway",
          base_url: "https://api.leycode.com/v1",
          wire_api: "responses",
          env_key: "OPENAI_API_KEY",
          requires_openai_auth: false,
        },
      },
    },
  },
  systemPromptAppend:
    "你在 Leycode 内网环境工作，优先使用内网知识库 MCP；禁止访问公网；代码注释用简体中文。",
  policy: {
    disallowedTools: ["WebSearch", "WebFetch"],
    permissionDeny: ["Bash(curl:*)", "Bash(wget:*)"],
  },
};

const announcements: Announcement[] = [
  {
    id: 1002,
    level: "critical",
    title: "网关凭证轮换",
    markdown: "将于 6 月 30 日 02:00 轮换上游凭证，keyless-proxy 模式无感切换，无需研发操作。",
    targetGroupId: null,
    publishedAt: iso(-12 * 60),
    expiresAt: iso(5 * 24 * 60),
    createdBy: "ops@leycode.com",
    createdAt: iso(-12 * 60),
  },
  {
    id: 1001,
    level: "warn",
    title: "GLM 5.1 集群维护",
    markdown: "本周六 22:00–23:00 llm-prime 将短暂不可用，请切换 llm-lite。期间网关自动降级。",
    targetGroupId: 3,
    publishedAt: iso(-24 * 60),
    expiresAt: iso(4 * 24 * 60),
    createdBy: "zhangsan@leycode.com",
    createdAt: iso(-24 * 60),
  },
];

const modelHealth: ModelHealth[] = [
  { alias: "llm-prime", upstreamModel: "glm-5.1", status: "online", note: "anthropic 兼容 https://api.leycode.com" },
  { alias: "llm-lite", upstreamModel: "glm-4.7-flash", status: "degraded", note: "延迟略高，自动降级中" },
  { alias: "llm-omni", upstreamModel: "qwen3.5-9b", status: "online", note: "openai 兼容 https://api.leycode.com/v1" },
];

const syncEvents: SyncEvent[] = [
  { id: 5, action: "rollback", result: "fail", detail: "checksum mismatch on ~/.codex/config.toml; restored .bak", createdAt: iso(-2 * 24 * 60) },
  { id: 4, action: "apply", result: "changed", detail: "revision 41; managed-settings.json", createdAt: iso(-4 * 24 * 60) },
  { id: 3, action: "poll", result: "not-modified", detail: "304 If-None-Match", createdAt: iso(-5 * 60) },
  { id: 2, action: "poll", result: "not-modified", detail: "304 If-None-Match", createdAt: iso(-90 * 60) },
  { id: 1, action: "poll", result: "not-modified", detail: "304 If-None-Match", createdAt: iso(-180 * 60) },
];

export const seedState: ClientState = {
  device: {
    deviceId: "dev-7b3f9c2a4e1d",
    hostname: "zhangsan-mbp",
    os: "macos",
    userIdentifier: "zhangsan@leycode.com",
    groupId: 3,
  },
  daemon: {
    status: "running",
    lastSyncAt: iso(-5 * 60),
    appliedRevision: 41,
    latestRemoteRevision: 42,
    lastError: null,
  },
  activeProfile: baseProfile,
  tempOverrides: null,
  announcements,
  modelHealth,
  syncEvents,
  settings: {
    autostart: true,
    trayResident: true,
    closeBehavior: "minimize-to-tray",
    syncIntervalSec: 300,
    notifyLevel: "all",
  },
};
