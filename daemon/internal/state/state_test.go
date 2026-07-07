package state

import (
	"os"
	"path/filepath"
	"testing"
)

func TestOpenEmptyDefaults(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	st := s.Get()
	if st.DeviceToken != "" || st.Bindings == nil || st.ProjectPaths == nil ||
		st.ProfileProjects == nil || st.PendingScopes == nil || st.LastApply.Groups == nil {
		t.Fatalf("空态应初始化所有 map/slice: %+v", st)
	}
}

func TestUpdatePersistsAtomically(t *testing.T) {
	dir := t.TempDir()
	s, _ := Open(dir)
	err := s.Update(func(st *State) {
		st.DeviceID = "dev-abc"
		st.DeviceToken = "ldk_secret"
		st.SyncEnabled = true
		st.ProjectPaths[PathKey(11, "pay-svc")] = []string{"/home/u/repo/pay-svc"}
	})
	if err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("state.json 应为 0600, got %v", fi.Mode().Perm())
	}
	// 重新打开可读回
	s2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	st := s2.Get()
	if st.DeviceID != "dev-abc" || st.ProjectPaths["11:pay-svc"][0] != "/home/u/repo/pay-svc" {
		t.Fatalf("读回不一致: %+v", st)
	}
}

func TestAnnouncementsRoundTrip(t *testing.T) {
	dir := t.TempDir()
	s, _ := Open(dir)
	exp := "2026-08-01T00:00:00.000Z"
	err := s.Update(func(st *State) {
		st.Announcements = []Announcement{
			{ID: 3, Level: "critical", Title: "T", Body: "B", PublishedAt: "2026-07-07T00:00:00.000Z", ExpiresAt: &exp},
		}
		st.AnnouncementsEtag = "a1"
		st.ShownAnnouncementIDs = []int64{3}
	})
	if err != nil {
		t.Fatal(err)
	}
	s2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	st := s2.Get()
	if len(st.Announcements) != 1 || st.Announcements[0].ID != 3 || *st.Announcements[0].ExpiresAt != exp ||
		st.AnnouncementsEtag != "a1" || len(st.ShownAnnouncementIDs) != 1 || st.ShownAnnouncementIDs[0] != 3 {
		t.Fatalf("公告字段读回不一致: %+v", st)
	}
}

func TestGetReturnsCopy(t *testing.T) {
	s, _ := Open(t.TempDir())
	st := s.Get()
	st.ProjectPaths["11:x"] = []string{"/tmp"}
	if len(s.Get().ProjectPaths) != 0 {
		t.Fatal("Get 应返回深拷贝，外部修改不得影响内部状态")
	}
}

func TestPathKey(t *testing.T) {
	if PathKey(11, "pay-svc") != "11:pay-svc" {
		t.Fatal("PathKey 格式应为 <pid>:<slug>")
	}
}
