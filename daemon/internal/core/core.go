// Package core 是 daemon 的状态机：命令处理（stdio）与长轮询回调（poller）
// 都经全局互斥串行化；HTTP 长轮询本体在锁外。
package core

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"leycode-daemon/internal/applier"
	"leycode-daemon/internal/hubapi"
	"leycode-daemon/internal/state"
)

type Core struct {
	mu  sync.Mutex
	log *slog.Logger
	st  *state.Store

	version string
	homeDir string

	api   *hubapi.Client
	emit  func(event string, payload map[string]any)
	waker interface{ Wake() }

	settings hubapi.ClientSettings

	mapping         map[int64]bool // 启用向导进行中
	configAvailable bool
	offline         bool
	authInvalid     bool
	basePending     bool
	baseDisabled    bool
	lastError       string
	failedFolders   map[string]string
}

func New(log *slog.Logger, st *state.Store, version, homeDir string, emit func(string, map[string]any)) *Core {
	c := &Core{
		log: log, st: st, version: version, homeDir: homeDir, emit: emit,
		settings:      hubapi.ClientSettings{LongPollWait: 25, EtagEnabled: true, FailureRollback: true},
		mapping:       map[int64]bool{},
		failedFolders: map[string]string{},
	}
	if s := st.Get(); s.ServerURL != "" {
		c.rebuildAPI(s.ServerURL)
	}
	return c
}

func (c *Core) SetWaker(w interface{ Wake() }) { c.waker = w }

func (c *Core) rebuildAPI(serverURL string) {
	api, err := hubapi.New(serverURL, func() string { return c.st.Get().DeviceToken }, c.log)
	if err != nil {
		c.log.Error("构建 hub 客户端失败", "serverUrl", serverURL, "err", err.Error())
		return
	}
	c.api = api
}

func (c *Core) APIClient() *hubapi.Client {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.api
}

// ---- poller.Hooks ----

func (c *Core) PollInfo() (bool, bool, string, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	st := c.st.Get()
	intent := "check"
	if st.SyncEnabled && st.InitialApplyConfirmed {
		intent = "apply"
	}
	return st.DeviceToken != "", c.authInvalid, st.LastSeenEtag, intent
}

func (c *Core) OnSettings(s hubapi.ClientSettings) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.settings = s
}

func (c *Core) AnnouncementsEtag() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.st.Get().AnnouncementsEtag
}

// OnAnnouncements 摄取全量 active 集（块五 §4.4/D5）：与已展示 id 集比对，
// 新公告逐条 emit announcement_new（critical 弹窗由 tray 侧决定）；
// 已展示集收敛为当前集（消失即出集；改期复活视为重新生效，会再弹）。
func (c *Core) OnAnnouncements(resp *hubapi.AnnouncementsResponse) {
	c.mu.Lock()
	defer c.mu.Unlock()
	st := c.st.Get()
	if resp.Etag == st.AnnouncementsEtag {
		return // dist_etag_enabled=false 恒 200 场景：集合未变，静默
	}
	shown := map[int64]bool{}
	for _, id := range st.ShownAnnouncementIDs {
		shown[id] = true
	}
	var fresh []hubapi.AnnouncementItem
	for _, a := range resp.Announcements {
		if !shown[a.ID] {
			fresh = append(fresh, a)
		}
	}
	c.st.Update(func(s *state.State) {
		s.Announcements = nil
		s.ShownAnnouncementIDs = nil
		for _, a := range resp.Announcements {
			s.Announcements = append(s.Announcements, state.Announcement{
				ID: a.ID, Level: a.Level, Title: a.Title, Body: a.Body,
				PublishedAt: a.PublishedAt, ExpiresAt: a.ExpiresAt,
			})
			s.ShownAnnouncementIDs = append(s.ShownAnnouncementIDs, a.ID)
		}
		s.AnnouncementsEtag = resp.Etag
	})
	for _, a := range fresh {
		c.emit("announcement_new", map[string]any{"id": a.ID, "level": a.Level, "title": a.Title})
		c.log.Info("新公告", "id", a.ID, "level", a.Level, "title", a.Title)
	}
	c.emitStateLocked()
}

func (c *Core) OnAuthInvalid(message string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.setAuthInvalidLocked(message)
	c.emitStateLocked()
}

func (c *Core) setAuthInvalidLocked(message string) {
	if !c.authInvalid {
		c.authInvalid = true
		c.lastError = "需要重新登录：" + message
		c.emit("auth_invalid", map[string]any{"message": message})
		c.log.Warn("鉴权失效", "message", message)
	}
}

func (c *Core) OnNetError(message string, consecutive int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lastError = message
	if !c.offline {
		c.offline = true
		c.emit("poll_error", map[string]any{"message": message})
		c.emitStateLocked()
	}
	c.log.Warn("轮询失败", "consecutive", consecutive, "err", message)
}

func (c *Core) OnRecovered() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.offline {
		c.offline = false
		c.lastError = ""
		c.emit("poll_recovered", map[string]any{})
		c.emitStateLocked()
		c.log.Info("网络已恢复")
	}
}

func (c *Core) HandlePayload(resp *hubapi.ConfigResponse, intent string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	prev := c.st.Get().ProfileProjects
	c.ingestLocked(resp)
	if intent == "apply" {
		c.applyAllLocked(resp, nil, false, prev)
	} else {
		d := c.differsLocked(resp)
		if d && !c.configAvailable {
			c.emit("config_available", map[string]any{})
			c.log.Info("发现新配置（check 轮询）", "etag", resp.Etag)
		}
		c.configAvailable = d
	}
	c.emitStateLocked()
}

// ---- payload 处理 ----

func pidKey(pid int64) string { return strconv.FormatInt(pid, 10) }

func (c *Core) differsLocked(resp *hubapi.ConfigResponse) bool {
	st := c.st.Get()
	if resp.Base != nil && (st.LastApply.Base == nil || st.LastApply.Base.Checksum != resp.Base.Checksum) {
		return true
	}
	for _, g := range resp.Groups {
		la, ok := st.LastApply.Groups[pidKey(g.ProfileID)]
		if !ok || la.Checksum != g.Checksum {
			return true
		}
	}
	return false
}

func (c *Core) ingestLocked(resp *hubapi.ConfigResponse) {
	if resp.BasePending != c.basePending || resp.BaseDisabled != c.baseDisabled {
		c.basePending, c.baseDisabled = resp.BasePending, resp.BaseDisabled
		c.emit("base_state", map[string]any{"pending": c.basePending, "disabled": c.baseDisabled})
		c.log.Info("基础配置状态迁移", "pending", c.basePending, "disabled", c.baseDisabled)
	}
	present := map[int64]bool{}
	for _, g := range resp.Groups {
		present[g.ProfileID] = true
	}
	st := c.st.Get()
	var removed []state.Binding
	for _, b := range st.Bindings {
		if present[b.ProfileID] || c.mapping[b.ProfileID] {
			continue
		}
		// 消失消解：暂停下发 vs 已删除（偏离说明 #6）
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		profiles, err := c.api.ListProfiles(ctx)
		cancel()
		if err != nil {
			c.log.Warn("绑定消失但 me/profiles 查询失败，保守保留", "profileId", b.ProfileID, "err", err.Error())
			continue
		}
		stillBound := false
		for _, p := range profiles {
			if p.ID == b.ProfileID && p.Bound {
				stillBound = true
			}
		}
		if stillBound {
			c.log.Info("配置集暂停下发（保留对账）", "profileId", b.ProfileID, "name", b.Name)
			continue
		}
		removed = append(removed, b)
	}
	c.st.Update(func(s *state.State) {
		s.LastSeenEtag = resp.Etag
		s.LastPollAt = time.Now().UTC().Format(time.RFC3339)
		for _, g := range resp.Groups {
			var ps []state.Project
			for _, p := range g.Projects {
				ps = append(ps, state.Project{Slug: p.Slug, Name: p.Name, TargetHint: p.TargetHint, Enabled: p.Enabled})
			}
			s.ProfileProjects[pidKey(g.ProfileID)] = ps
		}
		for _, rb := range removed {
			var keep []state.Binding
			for _, b := range s.Bindings {
				if b.ProfileID != rb.ProfileID {
					keep = append(keep, b)
				}
			}
			s.Bindings = keep
			delete(s.LastApply.Groups, pidKey(rb.ProfileID))
			delete(s.PendingScopes, pidKey(rb.ProfileID))
			delete(s.ProfileProjects, pidKey(rb.ProfileID))
		}
	})
	for _, rb := range removed {
		c.emit("binding_removed", map[string]any{"profileId": rb.ProfileID, "name": rb.Name})
		c.log.Info("配置集已被中台移除，本地文件保留", "profileId", rb.ProfileID, "name", rb.Name)
	}
}

func (c *Core) applyAllLocked(resp *hubapi.ConfigResponse, only *int64, evenIfEqual bool, prevProjects map[string][]state.Project) {
	st := c.st.Get()
	if only == nil && resp.Base != nil {
		diff := st.LastApply.Base == nil || st.LastApply.Base.Checksum != resp.Base.Checksum
		if evenIfEqual || diff {
			in := applier.RegionInput{Region: "base", RevisionID: resp.Base.RevisionID,
				Checksum: resp.Base.Checksum, Files: resp.Base.Files, NewapiToken: resp.Base.NewapiToken}
			c.applyRegionLocked(in, "", nil, nil)
		}
	}
	for _, g := range resp.Groups {
		if only != nil && *only != g.ProfileID {
			continue
		}
		if c.mapping[g.ProfileID] {
			c.log.Info("配置集映射向导进行中，跳过 apply", "profileId", g.ProfileID)
			continue
		}
		la, ok := st.LastApply.Groups[pidKey(g.ProfileID)]
		if !evenIfEqual && ok && la.Checksum == g.Checksum {
			continue // 200 全等静默（spec §7.1）
		}
		name := ""
		for _, b := range st.Bindings {
			if b.ProfileID == g.ProfileID {
				name = b.Name
			}
		}
		in := applier.RegionInput{Region: "group", ProfileID: g.ProfileID, RevisionID: g.RevisionID,
			Checksum: g.Checksum, Files: g.Files, Projects: g.Projects}
		prevSlugs, prevMaps := prevInfo(prevProjects[pidKey(g.ProfileID)], st.ProjectPaths, g.ProfileID)
		c.applyRegionLocked(in, name, prevSlugs, prevMaps)
	}
	// pending 的配置集若本轮未出现（如暂停下发）保持原状
	c.configAvailable = c.differsLocked(resp)
}

func prevInfo(prev []state.Project, paths map[string][]string, pid int64) ([]string, map[string][]string) {
	var slugs []string
	maps := map[string][]string{}
	for _, p := range prev {
		if !p.Enabled {
			continue
		}
		slugs = append(slugs, p.Slug)
		maps[p.Slug] = paths[state.PathKey(pid, p.Slug)]
	}
	return slugs, maps
}

func (c *Core) applyRegionLocked(in applier.RegionInput, profileName string, prevSlugs []string, prevMaps map[string][]string) {
	st := c.st.Get()
	mappings := map[string][]string{}
	if in.Region == "group" {
		for _, p := range in.Projects {
			mappings[p.Slug] = st.ProjectPaths[state.PathKey(in.ProfileID, p.Slug)]
		}
	}
	c.log.Info("开始 apply", "region", in.Region, "profileId", in.ProfileID, "checksum", in.Checksum)
	outcome, err := applier.Apply(c.log, in, c.homeDir, mappings, prevSlugs, prevMaps, c.settings.FailureRollback)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	rev := in.RevisionID
	var pidPtr *int64
	if in.Region == "group" {
		pidPtr = &in.ProfileID
	}
	if errors.Is(err, applier.ErrChecksumMismatch) {
		c.lastError = fmt.Sprintf("配置校验失败（%s 区），本轮放弃", in.Region)
		if aerr := c.api.Audit(ctx, hubapi.AuditBody{Action: "error", Tool: "claude", Region: in.Region,
			ProfileID: pidPtr, RevisionID: &rev, Checksum: in.Checksum, Result: "fail",
			Detail: "checksum 校验不符，未落盘"}); aerr != nil {
			c.log.Warn("audit 上报失败", "err", aerr.Error())
		}
		c.emit("apply_result", map[string]any{"region": in.Region, "profileId": in.ProfileID,
			"profileName": profileName, "result": "fail", "detail": "checksum 校验不符，未落盘"})
		return
	}
	// restore 事件上报
	for _, r := range outcome.Restores {
		res := "ok"
		if !r.OK {
			res = "fail"
		}
		if aerr := c.api.Audit(ctx, hubapi.AuditBody{Action: "restore", Tool: "claude", Region: in.Region,
			ProfileID: pidPtr, RevisionID: &rev, Checksum: in.Checksum, Result: res, Detail: r.Detail}); aerr != nil {
			c.log.Warn("restore 审计上报失败", "err", aerr.Error())
		}
	}
	// 回执
	ack := hubapi.AckBody{Region: in.Region, Tool: "claude", ProfileID: pidPtr, RevisionID: &rev,
		Checksum: in.Checksum, Result: outcome.Result, AppliedScopes: outcome.AppliedScopes,
		PendingScopes: outcome.PendingScopes, Detail: outcome.Detail}
	if aerr := c.api.Ack(ctx, ack); aerr != nil {
		c.log.Warn("apply 回执失败（本地状态照常推进）", "err", aerr.Error())
	}
	// 本地对账推进
	now := time.Now().UTC().Format(time.RFC3339)
	c.st.Update(func(s *state.State) {
		switch outcome.Result {
		case "changed", "noop":
			ra := state.RegionApplied{RevisionID: &rev, Checksum: in.Checksum, AppliedAt: now}
			if in.Region == "base" {
				s.LastApply.Base = &ra
			} else {
				s.LastApply.Groups[pidKey(in.ProfileID)] = ra
				delete(s.PendingScopes, pidKey(in.ProfileID))
			}
		case "partial":
			s.PendingScopes[pidKey(in.ProfileID)] = outcome.PendingScopes
		}
	})
	// failedFolders 刷新（按区前缀替换）
	prefix := "base:"
	if in.Region == "group" {
		prefix = pidKey(in.ProfileID) + ":"
	}
	for k := range c.failedFolders {
		if len(k) >= len(prefix) && k[:len(prefix)] == prefix {
			delete(c.failedFolders, k)
		}
	}
	for k, v := range outcome.FolderErrors {
		c.failedFolders[prefix+k] = v
	}
	if outcome.Result == "fail" {
		c.lastError = outcome.Detail
	}
	c.emit("apply_result", map[string]any{"region": in.Region, "profileId": in.ProfileID,
		"profileName": profileName, "result": outcome.Result, "detail": outcome.Detail})
	c.log.Info("apply 完成", "region", in.Region, "profileId", in.ProfileID, "result", outcome.Result, "detail", outcome.Detail)
}

// forceApplyLocked：check→apply 转换一律 force=1（spec §7.1）。
func (c *Core) forceApplyLocked(only *int64) error {
	if c.api == nil || c.st.Get().DeviceToken == "" {
		return fmt.Errorf("未登录")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	prev := c.st.Get().ProfileProjects
	resp, _, err := c.api.Config(ctx, hubapi.ConfigQuery{Wait: 0, Intent: "apply", Force: true})
	if err != nil {
		var ae *hubapi.APIError
		if errors.As(err, &ae) && ae.AuthFailed() {
			c.setAuthInvalidLocked(ae.Message)
		}
		return err
	}
	c.ingestLocked(resp)
	c.applyAllLocked(resp, only, true, prev)
	return nil
}

func hubapiConfigCheckForce() hubapi.ConfigQuery {
	return hubapi.ConfigQuery{Wait: 0, Intent: "check", Force: true}
}
