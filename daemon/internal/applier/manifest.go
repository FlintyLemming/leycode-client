package applier

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
)

const manifestName = "leycode-manifest.json"

// Manifest 是每个 scope 文件夹 .claude/ 内的受管清单（daemon 本地文件，不进 checksum）。
type Manifest struct {
	Region    string   `json:"region"`
	ProfileID int64    `json:"profileId,omitempty"`
	Checksum  string   `json:"checksum"`
	Files     []string `json:"files"`
}

func manifestPath(root string) string {
	return filepath.Join(root, ".claude", manifestName)
}

func readManifest(root string) *Manifest {
	b, err := os.ReadFile(manifestPath(root))
	if err != nil {
		return nil
	}
	var m Manifest
	if json.Unmarshal(b, &m) != nil {
		return nil
	}
	return &m
}

func writeManifest(root string, m Manifest) error {
	sort.Strings(m.Files)
	b, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(root, ".claude"), 0o755); err != nil {
		return err
	}
	return writeFileAtomic(manifestPath(root), append(b, '\n'), 0o644)
}
