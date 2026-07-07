// Package state 管理 daemon 的持久状态 state.json（0600、原子写）。
// device_token 是唯一落盘凭据；newapi token 永不落此文件。
package state

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

type Account struct {
	DisplayName string `json:"display_name"`
	Email       string `json:"email"`
}

type Group struct {
	ID   int64  `json:"id"`
	Slug string `json:"slug"`
	Name string `json:"name"`
}

type Binding struct {
	ProfileID int64  `json:"profile_id"`
	Tool      string `json:"tool"`
	Name      string `json:"name"`
	Slug      string `json:"slug"`
}

type Project struct {
	Slug       string `json:"slug"`
	Name       string `json:"name"`
	TargetHint string `json:"target_hint"`
	Enabled    bool   `json:"enabled"`
}

type RegionApplied struct {
	RevisionID *int64 `json:"revision_id"` // 发布覆盖竞态下可空（对账以 checksum 为准）
	Checksum   string `json:"checksum"`
	AppliedAt  string `json:"applied_at"`
}

type LastApply struct {
	Base   *RegionApplied           `json:"base,omitempty"`
	Groups map[string]RegionApplied `json:"groups"` // key = profileId 十进制串
}

// Announcement 缓存中台下发的 active 公告（块五 §4.4），重启即显。
type Announcement struct {
	ID          int64   `json:"id"`
	Level       string  `json:"level"`
	Title       string  `json:"title"`
	Body        string  `json:"body"`
	PublishedAt string  `json:"published_at"`
	ExpiresAt   *string `json:"expires_at,omitempty"`
}

type State struct {
	ServerURL             string               `json:"server_url,omitempty"`
	DeviceID              string               `json:"device_id,omitempty"`
	DeviceToken           string               `json:"device_token,omitempty"`
	Account               *Account             `json:"account,omitempty"`
	Group                 *Group               `json:"group,omitempty"`
	SyncEnabled           bool                 `json:"sync_enabled"`
	InitialApplyConfirmed bool                 `json:"initial_apply_confirmed"`
	Bindings              []Binding            `json:"bindings"`
	ProjectPaths          map[string][]string  `json:"project_paths"`
	ProfileProjects       map[string][]Project `json:"profile_projects"`
	LastApply             LastApply            `json:"last_apply"`
	PendingScopes         map[string][]string  `json:"pending_scopes"`
	LastSeenEtag          string               `json:"last_seen_etag,omitempty"`
	LastPollAt            string               `json:"last_poll_at,omitempty"`
	Announcements         []Announcement       `json:"announcements"`
	AnnouncementsEtag     string               `json:"announcements_etag,omitempty"`
	// 块五 D5 端侧去重：已展示公告 id 集，每次摄取后收敛为当前 active 集
	ShownAnnouncementIDs []int64 `json:"shown_announcement_ids"`
}

func PathKey(profileID int64, slug string) string {
	return fmt.Sprintf("%d:%s", profileID, slug)
}

type Store struct {
	mu   sync.Mutex
	path string
	st   State
}

func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("创建状态目录: %w", err)
	}
	s := &Store{path: filepath.Join(dir, "state.json")}
	b, err := os.ReadFile(s.path)
	switch {
	case os.IsNotExist(err):
		// 空态
	case err != nil:
		return nil, fmt.Errorf("读取 state.json: %w", err)
	default:
		if err := json.Unmarshal(b, &s.st); err != nil {
			return nil, fmt.Errorf("解析 state.json: %w", err)
		}
	}
	normalize(&s.st)
	return s, nil
}

func normalize(st *State) {
	if st.Bindings == nil {
		st.Bindings = []Binding{}
	}
	if st.ProjectPaths == nil {
		st.ProjectPaths = map[string][]string{}
	}
	if st.ProfileProjects == nil {
		st.ProfileProjects = map[string][]Project{}
	}
	if st.LastApply.Groups == nil {
		st.LastApply.Groups = map[string]RegionApplied{}
	}
	if st.PendingScopes == nil {
		st.PendingScopes = map[string][]string{}
	}
	if st.Announcements == nil {
		st.Announcements = []Announcement{}
	}
	if st.ShownAnnouncementIDs == nil {
		st.ShownAnnouncementIDs = []int64{}
	}
}

func (s *Store) Get() State {
	s.mu.Lock()
	defer s.mu.Unlock()
	return clone(s.st)
}

func clone(st State) State {
	// 经 JSON 往返做深拷贝：State 规模小、调用频率低，正确性优先
	b, _ := json.Marshal(st)
	var out State
	_ = json.Unmarshal(b, &out)
	normalize(&out)
	return out
}

func (s *Store) Update(fn func(*State)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := clone(s.st)
	fn(&next)
	normalize(&next)
	b, err := json.MarshalIndent(next, "", "  ")
	if err != nil {
		return fmt.Errorf("序列化 state: %w", err)
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return fmt.Errorf("写临时 state: %w", err)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		return fmt.Errorf("原子替换 state: %w", err)
	}
	s.st = next
	return nil
}
