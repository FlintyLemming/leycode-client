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
		{"", `""`},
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
