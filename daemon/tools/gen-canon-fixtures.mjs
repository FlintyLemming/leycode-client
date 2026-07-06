// 用与 hub computeChecksum 完全相同的算法生成兼容 fixtures。
// 运行：LC_ALL=en_US.UTF-8 node daemon/tools/gen-canon-fixtures.mjs > daemon/internal/canon/testdata/fixtures.json
// 注意：hub 用无参 localeCompare（服务器 locale 相关）；此处固定 en_US 生成，
// Go 侧以三候选试配吸收差异。
import { createHash } from "node:crypto";

function sortValue(v) {
  if (Array.isArray(v)) return v.map(sortValue);
  if (v !== null && typeof v === "object") {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortValue(v[k])]));
  }
  return v;
}
const canonicalize = (v) => JSON.stringify(sortValue(v));
const sortFiles = (fs) =>
  [...fs]
    .sort((a, b) => (a.scope === b.scope ? a.path.localeCompare(b.path) : a.scope.localeCompare(b.scope)))
    .map((f) => ({ scope: f.scope, path: f.path, content: f.content, executable: f.executable }));

function checksum(kind, auth, files, projects) {
  let payload;
  if (kind === "base") payload = { auth, files: sortFiles(files) };
  else {
    const enabled = projects.filter((p) => p.enabled).sort((a, b) => a.slug.localeCompare(b.slug));
    const slugs = new Set(enabled.map((p) => p.slug));
    payload = {
      projects: enabled.map((p) => ({ slug: p.slug, name: p.name, targetHint: p.targetHint })),
      files: sortFiles(files.filter((f) => slugs.has(f.scope))),
    };
  }
  return createHash("sha256").update(canonicalize(payload)).digest("hex");
}

const settingsContent = (baseUrl, ph) =>
  JSON.stringify({ env: { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: ph } }, null, 2) + "\n";

const auth1 = { mode: "newapi-token", baseUrl: "https://api.example.com/v1", tokenPlaceholder: "${LEYCODE_TOKEN}" };

const cases = [
  {
    name: "base-simple",
    kind: "base",
    auth: auth1,
    files: [
      { scope: "global", path: ".claude/settings.json", content: settingsContent(auth1.baseUrl, auth1.tokenPlaceholder), executable: false },
      { scope: "global", path: ".claude/rules/leycode/style.md", content: "# 规范\n中文内容、\"引号\"、反斜杠\\、tab\t行\n", executable: false },
      { scope: "global", path: ".claude/hooks/fmt.sh", content: "#!/bin/sh\necho ok\n", executable: true },
    ],
    projects: [],
  },
  {
    name: "base-case-mixed-and-controls",
    kind: "base",
    auth: auth1,
    files: [
      { scope: "global", path: ".claude/settings.json", content: settingsContent(auth1.baseUrl, auth1.tokenPlaceholder), executable: false },
      { scope: "global", path: ".claude/skills/B.md", content: "大写 B 控制字符 \b\f", executable: false },
      { scope: "global", path: ".claude/skills/a.md", content: "小写 a ✨ emoji", executable: false },
      { scope: "global", path: ".claude/skills/部署.md", content: "中文文件名", executable: false },
    ],
    projects: [],
  },
  {
    name: "group-two-projects",
    kind: "group",
    auth: null,
    files: [
      { scope: "web", path: ".claude/settings.json", content: "{\n  \"a\": 1\n}\n", executable: false },
      { scope: "pay-svc", path: ".claude/rules/leycode/pay.md", content: "pay 规则\n", executable: false },
      { scope: "pay-svc", path: ".claude/settings.json", content: "{}\n", executable: false },
    ],
    projects: [
      { slug: "web", name: "Web 前端", targetHint: "~/repo/web", enabled: true },
      { slug: "pay-svc", name: "支付服务", targetHint: "", enabled: true },
      { slug: "off", name: "已停用", targetHint: "", enabled: false },
    ],
  },
];

// files 以「固定乱序」输出（模拟服务端 Postgres 排序 ≠ canonical 排序），迫使 Go 侧走候选搜索
const shuffle = (arr) => [...arr].reverse();
const out = cases.map((c) => ({
  name: c.name,
  kind: c.kind,
  files: shuffle(c.files),
  projects: c.projects.filter((p) => p.enabled).map(({ slug, name, targetHint }) => ({ slug, name, targetHint, enabled: true })),
  checksum: checksum(c.kind, c.auth, c.files, c.projects),
}));
process.stdout.write(JSON.stringify(out, null, 2) + "\n");
