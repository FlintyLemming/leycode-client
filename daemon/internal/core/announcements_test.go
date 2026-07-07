package core

import (
	"sync"
	"testing"

	"leycode-daemon/internal/hubapi"
)

// emitFull 记录事件名与 payload（emitRec 只记名字，公告用例需校验 level/title）。
type emitFull struct {
	mu     sync.Mutex
	events []struct {
		name    string
		payload map[string]any
	}
}

func (e *emitFull) emit(event string, payload map[string]any) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.events = append(e.events, struct {
		name    string
		payload map[string]any
	}{event, payload})
}

func (e *emitFull) byName(name string) []map[string]any {
	e.mu.Lock()
	defer e.mu.Unlock()
	var out []map[string]any
	for _, ev := range e.events {
		if ev.name == name {
			out = append(out, ev.payload)
		}
	}
	return out
}

func annResp(etag string, items ...hubapi.AnnouncementItem) *hubapi.AnnouncementsResponse {
	return &hubapi.AnnouncementsResponse{Etag: etag, Announcements: items}
}

func item(id int64, level, title string) hubapi.AnnouncementItem {
	return hubapi.AnnouncementItem{ID: id, Level: level, Title: title, Body: "B", PublishedAt: "2026-07-07T00:00:00.000Z"}
}

func newAnnCore(t *testing.T, hubURL string) (*Core, *emitFull) {
	t.Helper()
	c, _ := newCore(t, hubURL)
	rec := &emitFull{}
	c.emit = rec.emit
	return c, rec
}

func TestOnAnnouncementsFirstIngestEmitsEach(t *testing.T) {
	hub := fakeHub(t)
	defer hub.Close()
	c, rec := newAnnCore(t, hub.URL)
	c.OnAnnouncements(annResp("a1", item(1, "critical", "紧急"), item(2, "info", "通知")))

	fresh := rec.byName("announcement_new")
	if len(fresh) != 2 || fresh[0]["level"] != "critical" || fresh[0]["title"] != "紧急" || fresh[1]["id"] != int64(2) {
		t.Fatalf("首次摄取应逐条 announcement_new: %v", fresh)
	}
	snap := mustDispatch(t, c, "status", nil)
	anns := snap["announcements"].([]any)
	if len(anns) != 2 || anns[0].(map[string]any)["title"] != "紧急" {
		t.Fatalf("快照应含公告: %v", anns)
	}
	if c.AnnouncementsEtag() != "a1" {
		t.Fatalf("etag 应持久化: %q", c.AnnouncementsEtag())
	}
}

func TestOnAnnouncementsSameEtagSilent(t *testing.T) {
	hub := fakeHub(t)
	defer hub.Close()
	c, rec := newAnnCore(t, hub.URL)
	c.OnAnnouncements(annResp("a1", item(1, "warn", "提醒")))
	before := len(rec.byName("announcement_new")) + len(rec.byName("state_changed"))
	// dist_etag_enabled=false 恒 200 场景：同 etag 再来一次须完全静默
	c.OnAnnouncements(annResp("a1", item(1, "warn", "提醒")))
	after := len(rec.byName("announcement_new")) + len(rec.byName("state_changed"))
	if after != before {
		t.Fatalf("同 etag 应静默: before=%d after=%d", before, after)
	}
}

func TestOnAnnouncementsDedupAndConverge(t *testing.T) {
	hub := fakeHub(t)
	defer hub.Close()
	c, rec := newAnnCore(t, hub.URL)
	c.OnAnnouncements(annResp("a1", item(1, "critical", "旧"), item(2, "info", "留")))
	// 撤回 1 号：集合缩小 → 不再弹、缓存收敛
	c.OnAnnouncements(annResp("a2", item(2, "info", "留")))
	if n := len(rec.byName("announcement_new")); n != 2 {
		t.Fatalf("撤回不应新弹: %d", n)
	}
	// 新增 3 号：只有 3 号弹（2 号已展示）
	c.OnAnnouncements(annResp("a3", item(2, "info", "留"), item(3, "warn", "新")))
	fresh := rec.byName("announcement_new")
	if len(fresh) != 3 || fresh[2]["id"] != int64(3) {
		t.Fatalf("仅新 id 应弹: %v", fresh)
	}
	snap := mustDispatch(t, c, "status", nil)
	if len(snap["announcements"].([]any)) != 2 {
		t.Fatalf("快照应为当前 active 集: %v", snap["announcements"])
	}
}

func TestLogoutClearsAnnouncements(t *testing.T) {
	hub := fakeHub(t)
	defer hub.Close()
	c, _ := newAnnCore(t, hub.URL)
	c.OnAnnouncements(annResp("a1", item(1, "info", "T")))
	snap := mustDispatch(t, c, "logout", nil)
	if len(snap["announcements"].([]any)) != 0 || c.AnnouncementsEtag() != "" {
		t.Fatalf("logout 应清空公告缓存与 etag: %v", snap["announcements"])
	}
}
