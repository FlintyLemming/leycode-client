# Leycode Daemon（Go · WSL 侧）Plan · Part 2/5 — Task D3–D4（checksum 复算/hub 客户端）

> 本文件是该实现计划的一部分。全局约束、契约附录与任务索引见 [00-overview.md](00-overview.md)——执行任何任务前先读它。任务按编号顺序执行。

### Task D3: canon 包（JS 兼容 canonical checksum + 三候选试配）

**Files:**
- Create: `daemon/internal/canon/canon.go`
- Create: `daemon/tools/gen-canon-fixtures.mjs`
- Create: `daemon/internal/canon/testdata/fixtures.json`（由脚本生成后提交）
- Test: `daemon/internal/canon/canon_test.go`

**Interfaces:**
- Produces:
  - `canon.File{Scope, Path, Content string; Executable bool}`、`canon.Project{Slug, Name, TargetHint string}`
  - `canon.VerifyBase(files []File, expected string) (matched string, ok bool)`（内部从 `.claude/settings.json` 内容反推 auth；matched ∈ {"recv","bytewise","collate"}，日志用）
  - `canon.VerifyGroup(files []File, projects []Project, expected string) (matched string, ok bool)`
  - `canon.EscapeJSONString(s string) string`（JS `JSON.stringify` 字节级兼容）
- Consumes: 无（叶子包）。Task D8 的 region 校验调用 Verify*。

**背景（必读）**：hub 发布时 `computeChecksum`（`apps/server/src/modules/profiles/service.ts:603`）＝ `sha256(canonicalize(payload))`，其中 canonicalize 是「递归键排序后 JSON.stringify」；files 以 `localeCompare` 按 (scope, path) 排序、projects 以 `localeCompare` 按 slug 排序。payload 形态：
- base：`{"auth":{"baseUrl":…,"mode":"newapi-token","tokenPlaceholder":…},"files":[{"content":…,"executable":…,"path":…,"scope":…},…]}`（键已按字典序）
- group：`{"files":[…],"projects":[{"name":…,"slug":…,"targetHint":…},…]}`

config 响应不含 auth，但 base 的 `.claude/settings.json` 内容里有物化的 `env.ANTHROPIC_BASE_URL`（= auth.baseUrl 原值）与 `env.ANTHROPIC_AUTH_TOKEN`（= auth.tokenPlaceholder 原值），mode 恒 `"newapi-token"`——由此重建 auth。

`localeCompare` 是 ICU 排序、依赖 hub 服务器 locale；Go 无法保证逐字节复刻，故做三候选试配（响应原序 / 字节序 / x/text collate root）。三者全不中才算校验失败。

- [ ] **Step 1: 生成 Node fixtures（先做，测试依赖它）**

`daemon/tools/gen-canon-fixtures.mjs`：

```js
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
      { scope: "global", path: ".claude/skills/B.md", content: "大写 B 控制字符 \b\f", executable: false },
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
```

Run: `LC_ALL=en_US.UTF-8 node daemon/tools/gen-canon-fixtures.mjs > daemon/internal/canon/testdata/fixtures.json`（目录先 `mkdir -p daemon/internal/canon/testdata`）
Expected: fixtures.json 生成，含 3 个 case、每个有 64 位 hex checksum。

- [ ] **Step 2: 写失败测试**

`daemon/internal/canon/canon_test.go`：

```go
package canon

import (
	"encoding/json"
	"os"
	"testing"
)

type fixture struct {
	Name     string    `json:"name"`
	Kind     string    `json:"kind"`
	Files    []File    `json:"files"`
	Projects []Project `json:"projects"`
	Checksum string    `json:"checksum"`
}

func TestEscapeJSONString(t *testing.T) {
	cases := []struct{ in, want string }{
		{`plain`, `"plain"`},
		{"quote\"back\\slash", `"quote\"back\\slash"`},
		{"\b\f\n\r\t", `"\b\f\n\r\t"`},
		{"", `""`},
		{"中文✨", `"中文✨"`},
	}
	for _, c := range cases {
		if got := EscapeJSONString(c.in); got != c.want {
			t.Errorf("EscapeJSONString(%q) = %s, want %s", c.in, got, c.want)
		}
	}
}

func TestFixtures(t *testing.T) {
	b, err := os.ReadFile("testdata/fixtures.json")
	if err != nil {
		t.Fatalf("fixtures 未生成？先跑 gen-canon-fixtures.mjs: %v", err)
	}
	var fixtures []fixture
	if err := json.Unmarshal(b, &fixtures); err != nil {
		t.Fatal(err)
	}
	for _, f := range fixtures {
		t.Run(f.Name, func(t *testing.T) {
			var matched string
			var ok bool
			if f.Kind == "base" {
				matched, ok = VerifyBase(f.Files, f.Checksum)
			} else {
				var ps []Project
				for _, p := range f.Projects {
					ps = append(ps, Project{Slug: p.Slug, Name: p.Name, TargetHint: p.TargetHint})
				}
				matched, ok = VerifyGroup(f.Files, ps, f.Checksum)
			}
			if !ok {
				t.Fatalf("checksum 三候选均不匹配（fixtures 为乱序输入，应有候选命中）")
			}
			t.Logf("matched ordering: %s", matched)
		})
	}
}

func TestVerifyRejectsTampered(t *testing.T) {
	files := []File{{Scope: "global", Path: ".claude/settings.json",
		Content: "{\n  \"env\": {\n    \"ANTHROPIC_BASE_URL\": \"https://x\",\n    \"ANTHROPIC_AUTH_TOKEN\": \"${LEYCODE_TOKEN}\"\n  }\n}\n", Executable: false}}
	if _, ok := VerifyBase(files, "0000000000000000000000000000000000000000000000000000000000000000"); ok {
		t.Fatal("被篡改的 checksum 不应通过")
	}
}
```

（fixture 的 `Projects` JSON 带 `enabled` 字段，`canon.Project` 无该字段——测试里重建切片规避；`File` 四字段与 fixture 完全同名。）

- [ ] **Step 3: 跑测试确认失败**

Run: `cd daemon && go test ./internal/canon/`
Expected: FAIL（包不存在）

- [ ] **Step 4: 实现 canon**

先取依赖：`cd daemon && go get golang.org/x/text@latest`

`daemon/internal/canon/canon.go`：

```go
// Package canon 复算 hub 发布快照的 checksum（写盘前完整性校验，spec §7.3 ①）。
// hub 用 JS localeCompare 排序 + JSON.stringify 序列化；本包用
// 「响应原序 / 字节序 / x-text collate(root)」三候选试配吸收排序差异，
// JSON 序列化则逐字节复刻 JSON.stringify。
package canon

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

type File struct {
	Scope      string `json:"scope"`
	Path       string `json:"path"`
	Content    string `json:"content"`
	Executable bool   `json:"executable"`
}

type Project struct {
	Slug       string `json:"slug"`
	Name       string `json:"name"`
	TargetHint string `json:"targetHint"`
}

// EscapeJSONString 复刻 ECMA-262 JSON.stringify 的字符串序列化（含双引号）。
func EscapeJSONString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(&b, `\u%04x`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

func writeFiles(b *strings.Builder, files []File) {
	b.WriteString(`"files":[`)
	for i, f := range files {
		if i > 0 {
			b.WriteByte(',')
		}
		// 键按字典序：content < executable < path < scope
		b.WriteString(`{"content":`)
		b.WriteString(EscapeJSONString(f.Content))
		b.WriteString(`,"executable":`)
		if f.Executable {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
		b.WriteString(`,"path":`)
		b.WriteString(EscapeJSONString(f.Path))
		b.WriteString(`,"scope":`)
		b.WriteString(EscapeJSONString(f.Scope))
		b.WriteByte('}')
	}
	b.WriteByte(']')
}

// BaseChecksum 对「已按某候选顺序排好」的 files 计算 base 区 checksum（导出供测试与调试日志）。
func BaseChecksum(baseURL, placeholder string, files []File) string {
	var b strings.Builder
	// 顶层键序：auth < files；auth 键序：baseUrl < mode < tokenPlaceholder
	b.WriteString(`{"auth":{"baseUrl":`)
	b.WriteString(EscapeJSONString(baseURL))
	b.WriteString(`,"mode":"newapi-token","tokenPlaceholder":`)
	b.WriteString(EscapeJSONString(placeholder))
	b.WriteString(`},`)
	writeFiles(&b, files)
	b.WriteByte('}')
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:])
}

// GroupChecksum 同上，group 区形态。
func GroupChecksum(files []File, projects []Project) string {
	var b strings.Builder
	// 顶层键序：files < projects；project 键序：name < slug < targetHint
	b.WriteByte('{')
	writeFiles(&b, files)
	b.WriteString(`,"projects":[`)
	for i, p := range projects {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`{"name":`)
		b.WriteString(EscapeJSONString(p.Name))
		b.WriteString(`,"slug":`)
		b.WriteString(EscapeJSONString(p.Slug))
		b.WriteString(`,"targetHint":`)
		b.WriteString(EscapeJSONString(p.TargetHint))
		b.WriteByte('}')
	}
	b.WriteString(`]}`)
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:])
}

type ordering struct {
	name    string
	fileCmp func(a, b File) int
	projCmp func(a, b Project) int
}

func orderings() []ordering {
	col := collate.New(language.Und)
	byteFile := func(a, b File) int {
		if a.Scope != b.Scope {
			return strings.Compare(a.Scope, b.Scope)
		}
		return strings.Compare(a.Path, b.Path)
	}
	colFile := func(a, b File) int {
		if c := col.CompareString(a.Scope, b.Scope); c != 0 {
			return c
		}
		return col.CompareString(a.Path, b.Path)
	}
	return []ordering{
		{name: "recv", fileCmp: nil, projCmp: nil}, // 保持响应原序
		{name: "bytewise", fileCmp: byteFile, projCmp: func(a, b Project) int { return strings.Compare(a.Slug, b.Slug) }},
		{name: "collate", fileCmp: colFile, projCmp: func(a, b Project) int { return col.CompareString(a.Slug, b.Slug) }},
	}
}

func applyOrder[T any](in []T, cmp func(a, b T) int) []T {
	out := make([]T, len(in))
	copy(out, in)
	if cmp != nil {
		sort.SliceStable(out, func(i, j int) bool { return cmp(out[i], out[j]) < 0 })
	}
	return out
}

// AuthFromSettings 从 base 区物化后的 .claude/settings.json 内容反推 auth。
func AuthFromSettings(files []File) (baseURL, placeholder string, err error) {
	for _, f := range files {
		if f.Path != ".claude/settings.json" {
			continue
		}
		var doc struct {
			Env map[string]any `json:"env"`
		}
		if e := json.Unmarshal([]byte(f.Content), &doc); e != nil {
			return "", "", fmt.Errorf("settings.json 非法 JSON: %w", e)
		}
		u, _ := doc.Env["ANTHROPIC_BASE_URL"].(string)
		p, _ := doc.Env["ANTHROPIC_AUTH_TOKEN"].(string)
		if u == "" || p == "" {
			return "", "", fmt.Errorf("settings.json 缺少物化的 auth env 键")
		}
		return u, p, nil
	}
	return "", "", fmt.Errorf("base 载荷缺少 .claude/settings.json")
}

func VerifyBase(files []File, expected string) (matched string, ok bool) {
	baseURL, placeholder, err := AuthFromSettings(files)
	if err != nil {
		return "", false
	}
	for _, o := range orderings() {
		if BaseChecksum(baseURL, placeholder, applyOrder(files, o.fileCmp)) == expected {
			return o.name, true
		}
	}
	return "", false
}

func VerifyGroup(files []File, projects []Project, expected string) (matched string, ok bool) {
	for _, o := range orderings() {
		if GroupChecksum(applyOrder(files, o.fileCmp), applyOrder(projects, o.projCmp)) == expected {
			return o.name, true
		}
	}
	return "", false
}
```

- [ ] **Step 5: 跑测试通过**

Run: `cd daemon && go test ./internal/canon/ -v`
Expected: PASS；`TestFixtures` 各 case 日志显示命中的 ordering（乱序输入应命中 `bytewise` 或 `collate`）。

- [ ] **Step 6: Commit**

```bash
git add daemon/internal/canon/ daemon/tools/ daemon/go.mod daemon/go.sum
git commit -m "feat(daemon): JS 兼容 canonical checksum 复算（三候选排序试配 + Node fixtures）"
```

---

### Task D4: hubapi 包（中台 REST 客户端）

**Files:**
- Create: `daemon/internal/hubapi/types.go`
- Create: `daemon/internal/hubapi/client.go`
- Test: `daemon/internal/hubapi/client_test.go`

**Interfaces:**
- Produces（Task D9/D10 消费）:
  - wire 类型：`ConfigFile / ConfigProject / ConfigBase / ConfigGroup / ConfigResponse / ProfileOption / GroupOption / BindingDto / AckBody / AuditBody / ClientSettings`
  - `hubapi.New(baseURL string, token func() string, log *slog.Logger) (*Client, error)`
  - `(*Client) Config(ctx, q ConfigQuery) (resp *ConfigResponse, notModified bool, err error)`；`ConfigQuery{IfNoneMatch string; Wait int; Intent string; Force bool}`
  - `(*Client) Ack(ctx, AckBody) error`、`Audit(ctx, AuditBody) error`
  - `(*Client) ListProfiles(ctx) ([]ProfileOption, error)`、`ListGroups(ctx) ([]GroupOption, error)`
  - `(*Client) AddBinding(ctx, profileID int64) ([]BindingDto, error)`、`RemoveBinding(ctx, profileID int64) ([]BindingDto, error)`
  - `(*Client) SetGroup(ctx, groupID int64) (GroupOption, error)`、`SetSync(ctx, enabled bool) error`
  - `(*Client) Settings(ctx, etag string) (s *ClientSettings, newEtag string, notModified bool, err error)`
  - `*APIError{Status int; Code, Message string}`，方法 `AuthFailed() bool`（401/403）
- Consumes: 无内部包。

- [ ] **Step 1: 写失败测试**

`daemon/internal/hubapi/client_test.go`：

```go
package hubapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func nopLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func TestConfigSendsAuthAndQuery(t *testing.T) {
	var gotAuth, gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"base":null,"basePending":true,"baseDisabled":false,"groups":[],"etag":"base:none"}`)
	}))
	defer srv.Close()
	c, _ := New(srv.URL, func() string { return "ldk_test" }, nopLog())
	resp, notMod, err := c.Config(context.Background(), ConfigQuery{IfNoneMatch: "base:x", Wait: 5, Intent: "check", Force: false})
	if err != nil || notMod {
		t.Fatalf("err=%v notMod=%v", err, notMod)
	}
	if gotAuth != "Bearer ldk_test" {
		t.Fatalf("Authorization 错误: %q", gotAuth)
	}
	// camelCase query 键
	for _, k := range []string{"tool=claude", "ifNoneMatch=base%3Ax", "wait=5", "intent=check", "force=0"} {
		if !strings.Contains(gotQuery, k) {
			t.Fatalf("query 缺少 %s，got %s", k, gotQuery)
		}
	}
	if !resp.BasePending {
		t.Fatal("basePending 未解出")
	}
}

func TestConfig304(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotModified)
	}))
	defer srv.Close()
	c, _ := New(srv.URL, func() string { return "ldk_t" }, nopLog())
	_, notMod, err := c.Config(context.Background(), ConfigQuery{Wait: 0, Intent: "check"})
	if err != nil || !notMod {
		t.Fatalf("304 应返回 notModified，err=%v", err)
	}
}

func TestAPIErrorAndAuthFailed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(401)
		io.WriteString(w, `{"error":"DEVICE_TOKEN_INVALID","message":"缺少设备令牌"}`)
	}))
	defer srv.Close()
	c, _ := New(srv.URL, func() string { return "" }, nopLog())
	_, _, err := c.Config(context.Background(), ConfigQuery{Intent: "check"})
	var ae *APIError
	if !errors.As(err, &ae) || ae.Code != "DEVICE_TOKEN_INVALID" || !ae.AuthFailed() {
		t.Fatalf("应解析出 APIError(401): %v", err)
	}
}

func TestAckPostsCamelCaseBody(t *testing.T) {
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewDecoder(r.Body).Decode(&body)
		io.WriteString(w, `{"ok":true}`)
	}))
	defer srv.Close()
	c, _ := New(srv.URL, func() string { return "ldk_t" }, nopLog())
	pid := int64(11)
	rev := int64(57)
	err := c.Ack(context.Background(), AckBody{
		Region: "group", Tool: "claude", ProfileID: &pid, RevisionID: &rev,
		Checksum: "abc", Result: "partial", PendingScopes: []string{"api"}, Detail: "d",
	})
	if err != nil {
		t.Fatal(err)
	}
	if body["profileId"] != float64(11) || body["revisionId"] != float64(57) || body["pendingScopes"].([]any)[0] != "api" {
		t.Fatalf("wire 键须为 camelCase: %v", body)
	}
}

func TestSettingsEtag(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") == "e1" {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", "e1")
		io.WriteString(w, `{"clientSettings":{"longPollWait":25,"etagEnabled":true,"failureRollback":true}}`)
	}))
	defer srv.Close()
	c, _ := New(srv.URL, func() string { return "ldk_t" }, nopLog())
	s, etag, notMod, err := c.Settings(context.Background(), "")
	if err != nil || notMod || etag != "e1" || s.LongPollWait != 25 {
		t.Fatalf("settings 首取失败: %v %v %v", err, etag, s)
	}
	_, _, notMod, err = c.Settings(context.Background(), "e1")
	if err != nil || !notMod {
		t.Fatalf("带 etag 应 304: %v", err)
	}
}
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd daemon && go test ./internal/hubapi/`
Expected: FAIL（包不存在）

- [ ] **Step 3: 实现 types.go**

```go
package hubapi

// wire 类型与 hub packages/shared/src/api.ts 逐字段对齐（camelCase）。

type ConfigFile struct {
	Scope      string `json:"scope"`
	Path       string `json:"path"`
	Content    string `json:"content"`
	Executable bool   `json:"executable"`
}

type ConfigProject struct {
	Slug       string `json:"slug"`
	Name       string `json:"name"`
	TargetHint string `json:"targetHint"`
	Enabled    bool   `json:"enabled"`
}

type ConfigBase struct {
	RevisionID  int64        `json:"revisionId"`
	Checksum    string       `json:"checksum"`
	Files       []ConfigFile `json:"files"`
	NewapiToken string       `json:"newapiToken,omitempty"` // 仅 intent=apply；禁止入日志
}

type ConfigGroup struct {
	ProfileID  int64           `json:"profileId"`
	RevisionID int64           `json:"revisionId"`
	Checksum   string          `json:"checksum"`
	Files      []ConfigFile    `json:"files"`
	Projects   []ConfigProject `json:"projects"`
}

type ConfigResponse struct {
	Base         *ConfigBase   `json:"base"`
	BasePending  bool          `json:"basePending"`
	BaseDisabled bool          `json:"baseDisabled"`
	Groups       []ConfigGroup `json:"groups"`
	Etag         string        `json:"etag"`
}

type ProfileOption struct {
	ID                  int64  `json:"id"`
	Name                string `json:"name"`
	Slug                string `json:"slug"`
	UpdatedAt           string `json:"updatedAt"`
	DistributionEnabled bool   `json:"distributionEnabled"`
	Bound               bool   `json:"bound"`
}

type GroupOption struct {
	ID   int64  `json:"id"`
	Slug string `json:"slug"`
	Name string `json:"name"`
	Role string `json:"role,omitempty"`
}

type BindingDto struct {
	Tool            string   `json:"tool"`
	ProfileID       int64    `json:"profileId"`
	ProfileName     string   `json:"profileName"`
	ProfileSlug     string   `json:"profileSlug"`
	AppliedChecksum *string  `json:"appliedChecksum"`
	PendingScopes   []string `json:"pendingScopes"`
	BoundAt         string   `json:"boundAt"`
}

type AckBody struct {
	Region        string   `json:"region"` // base | group
	Tool          string   `json:"tool"`
	ProfileID     *int64   `json:"profileId,omitempty"` // group 区必带
	RevisionID    *int64   `json:"revisionId"`          // 可 null
	Checksum      string   `json:"checksum"`
	Result        string   `json:"result"` // changed|noop|partial|fail
	AppliedScopes []string `json:"appliedScopes,omitempty"`
	PendingScopes []string `json:"pendingScopes,omitempty"`
	Detail        string   `json:"detail"`
}

type AuditBody struct {
	Action     string `json:"action"` // restore | error
	Tool       string `json:"tool"`
	Region     string `json:"region,omitempty"`
	ProfileID  *int64 `json:"profileId,omitempty"`
	RevisionID *int64 `json:"revisionId,omitempty"`
	Checksum   string `json:"checksum,omitempty"`
	Result     string `json:"result"` // ok | fail
	Detail     string `json:"detail"`
}

type ClientSettings struct {
	LongPollWait    int  `json:"longPollWait"`
	EtagEnabled     bool `json:"etagEnabled"`
	FailureRollback bool `json:"failureRollback"`
}
```

- [ ] **Step 4: 实现 client.go**

```go
package hubapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// APIError 是 hub 的结构化错误 {error, message}。
type APIError struct {
	Status  int
	Code    string
	Message string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("hub %d %s: %s", e.Status, e.Code, e.Message)
}

// AuthFailed 表示成员门控/令牌失效（401/403），须停轮询转重登录。
func (e *APIError) AuthFailed() bool { return e.Status == 401 || e.Status == 403 }

type Client struct {
	base  *url.URL
	token func() string
	http  *http.Client
	log   *slog.Logger
}

func New(baseURL string, token func() string, log *slog.Logger) (*Client, error) {
	u, err := url.Parse(baseURL)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, fmt.Errorf("非法中台地址 %q", baseURL)
	}
	return &Client{base: u, token: token, http: &http.Client{}, log: log}, nil
}

// do 发起请求；out 非 nil 时解 JSON。返回 http 状态码。
// 日志只记 method/path/status/耗时——响应体可能含密钥，禁止整体入日志。
func (c *Client) do(ctx context.Context, method, path string, q url.Values, body any, out any, timeout time.Duration) (int, error) {
	u := *c.base
	u.Path = path
	if q != nil {
		u.RawQuery = q.Encode()
	}
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return 0, err
		}
		rd = bytes.NewReader(b)
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, method, u.String(), rd)
	if err != nil {
		return 0, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if t := c.token(); t != "" {
		req.Header.Set("Authorization", "Bearer "+t)
	}
	req.Header.Set("User-Agent", "leycode-daemon")
	start := time.Now()
	resp, err := c.http.Do(req)
	if err != nil {
		c.log.Warn("hub 请求失败", "method", method, "path", path, "err", err.Error())
		return 0, err
	}
	defer resp.Body.Close()
	c.log.Debug("hub 请求", "method", method, "path", path, "status", resp.StatusCode, "ms", time.Since(start).Milliseconds())
	if resp.StatusCode == http.StatusNotModified {
		return resp.StatusCode, nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return resp.StatusCode, fmt.Errorf("读响应: %w", err)
	}
	if resp.StatusCode >= 400 {
		ae := &APIError{Status: resp.StatusCode, Code: "UNKNOWN", Message: string(truncate(raw, 200))}
		var e struct {
			Error   string `json:"error"`
			Message string `json:"message"`
		}
		if json.Unmarshal(raw, &e) == nil && e.Error != "" {
			ae.Code, ae.Message = e.Error, e.Message
		}
		c.log.Warn("hub 错误响应", "method", method, "path", path, "status", ae.Status, "code", ae.Code, "message", ae.Message)
		return resp.StatusCode, ae
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			return resp.StatusCode, fmt.Errorf("解析响应 %s: %w", path, err)
		}
	}
	return resp.StatusCode, nil
}

func truncate(b []byte, n int) []byte {
	if len(b) <= n {
		return b
	}
	return b[:n]
}

type ConfigQuery struct {
	IfNoneMatch string
	Wait        int
	Intent      string // check | apply
	Force       bool
}

func (c *Client) Config(ctx context.Context, q ConfigQuery) (*ConfigResponse, bool, error) {
	v := url.Values{}
	v.Set("tool", "claude")
	v.Set("wait", strconv.Itoa(q.Wait))
	v.Set("intent", q.Intent)
	if q.Force {
		v.Set("force", "1")
	} else {
		v.Set("force", "0")
	}
	if q.IfNoneMatch != "" {
		v.Set("ifNoneMatch", q.IfNoneMatch)
	}
	var out ConfigResponse
	status, err := c.do(ctx, http.MethodGet, "/api/device/config", v, nil, &out, time.Duration(q.Wait+15)*time.Second)
	if err != nil {
		return nil, false, err
	}
	if status == http.StatusNotModified {
		return nil, true, nil
	}
	return &out, false, nil
}

const stdTimeout = 30 * time.Second

func (c *Client) Ack(ctx context.Context, body AckBody) error {
	_, err := c.do(ctx, http.MethodPost, "/api/device/apply/ack", nil, body, nil, stdTimeout)
	return err
}

func (c *Client) Audit(ctx context.Context, body AuditBody) error {
	_, err := c.do(ctx, http.MethodPost, "/api/device/audit", nil, body, nil, stdTimeout)
	return err
}

func (c *Client) ListProfiles(ctx context.Context) ([]ProfileOption, error) {
	v := url.Values{"tool": {"claude"}}
	var out struct {
		Profiles []ProfileOption `json:"profiles"`
	}
	_, err := c.do(ctx, http.MethodGet, "/api/device/me/profiles", v, nil, &out, stdTimeout)
	return out.Profiles, err
}

func (c *Client) ListGroups(ctx context.Context) ([]GroupOption, error) {
	var out struct {
		Groups []GroupOption `json:"groups"`
	}
	_, err := c.do(ctx, http.MethodGet, "/api/device/me/groups", nil, nil, &out, stdTimeout)
	return out.Groups, err
}

func (c *Client) AddBinding(ctx context.Context, profileID int64) ([]BindingDto, error) {
	var out struct {
		Bindings []BindingDto `json:"bindings"`
	}
	_, err := c.do(ctx, http.MethodPost, "/api/device/binding", nil,
		map[string]any{"tool": "claude", "profileId": profileID}, &out, stdTimeout)
	return out.Bindings, err
}

func (c *Client) RemoveBinding(ctx context.Context, profileID int64) ([]BindingDto, error) {
	v := url.Values{"tool": {"claude"}, "profileId": {strconv.FormatInt(profileID, 10)}}
	var out struct {
		Bindings []BindingDto `json:"bindings"`
	}
	_, err := c.do(ctx, http.MethodDelete, "/api/device/binding", v, nil, &out, stdTimeout)
	return out.Bindings, err
}

func (c *Client) SetGroup(ctx context.Context, groupID int64) (GroupOption, error) {
	var out struct {
		OK    bool        `json:"ok"`
		Group GroupOption `json:"group"`
	}
	_, err := c.do(ctx, http.MethodPut, "/api/device/group", nil, map[string]any{"groupId": groupID}, &out, stdTimeout)
	return out.Group, err
}

func (c *Client) SetSync(ctx context.Context, enabled bool) error {
	_, err := c.do(ctx, http.MethodPut, "/api/device/sync", nil, map[string]any{"enabled": enabled}, nil, stdTimeout)
	return err
}

// Settings 用真 HTTP 头 If-None-Match / ETag（与 config 的 query 参数不同！）。
func (c *Client) Settings(ctx context.Context, etag string) (*ClientSettings, string, bool, error) {
	u := *c.base
	u.Path = "/api/device/settings"
	cctx, cancel := context.WithTimeout(ctx, stdTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, "", false, err
	}
	if t := c.token(); t != "" {
		req.Header.Set("Authorization", "Bearer "+t)
	}
	if etag != "" {
		req.Header.Set("If-None-Match", etag)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, "", false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotModified {
		return nil, etag, true, nil
	}
	if resp.StatusCode >= 400 {
		return nil, "", false, &APIError{Status: resp.StatusCode, Code: "SETTINGS_FAILED", Message: resp.Status}
	}
	var out struct {
		ClientSettings ClientSettings `json:"clientSettings"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, "", false, err
	}
	return &out.ClientSettings, resp.Header.Get("ETag"), false, nil
}
```

- [ ] **Step 5: 跑测试通过**

Run: `cd daemon && go test ./internal/hubapi/`
Expected: PASS（5 个用例）

- [ ] **Step 6: Commit**

```bash
git add daemon/internal/hubapi/
git commit -m "feat(daemon): 中台 REST 客户端（camelCase wire、304/ETag、错误映射、脱敏日志）"
```
