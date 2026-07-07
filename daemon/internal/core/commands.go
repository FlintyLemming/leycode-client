package core

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"leycode-daemon/internal/state"
	"leycode-daemon/internal/stdio"
)

func errOf(code, msg string) *stdio.Error { return &stdio.Error{Code: code, Message: msg} }

func (c *Core) Dispatch(cmd string, raw json.RawMessage) (any, *stdio.Error) {
	start := time.Now()
	data, herr := c.dispatch(cmd, raw)
	if herr != nil {
		c.log.Warn("命令失败", "cmd", cmd, "code", herr.Code, "message", herr.Message, "ms", time.Since(start).Milliseconds())
	} else {
		c.log.Info("命令完成", "cmd", cmd, "ms", time.Since(start).Milliseconds())
	}
	return data, herr
}

func (c *Core) dispatch(cmd string, raw json.RawMessage) (any, *stdio.Error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	switch cmd {
	case "status":
		return c.snapshotLocked(), nil
	case "adopt_device":
		return c.cmdAdopt(raw)
	case "list_groups":
		return c.cmdListGroups()
	case "list_profiles":
		return c.cmdListProfiles()
	case "set_group":
		return c.cmdSetGroup(raw)
	case "enable_binding":
		return c.cmdEnableBinding(raw)
	case "commit_binding_paths":
		return c.cmdCommitBindingPaths(raw)
	case "cancel_binding", "disable_binding":
		return c.cmdRemoveBinding(raw, cmd)
	case "set_project_paths":
		return c.cmdSetProjectPaths(raw)
	case "set_sync":
		return c.cmdSetSync(raw)
	case "apply_now":
		return c.cmdApplyNow(raw)
	case "confirm_initial_apply":
		return c.cmdConfirmInitialApply()
	case "logout":
		return c.cmdLogout()
	default:
		return nil, errOf("UNKNOWN_CMD", "未知命令 "+cmd)
	}
}

func (c *Core) requireLoggedInLocked() *stdio.Error {
	if c.api == nil || c.st.Get().DeviceToken == "" {
		return errOf("NOT_LOGGED_IN", "设备尚未登记")
	}
	return nil
}

func ctx30() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 30*time.Second)
}

func (c *Core) cmdAdopt(raw json.RawMessage) (any, *stdio.Error) {
	var a struct {
		ServerURL   string `json:"serverUrl"`
		DeviceID    string `json:"deviceId"`
		DeviceToken string `json:"deviceToken"`
		SyncEnabled bool   `json:"syncEnabled"`
		Group       struct {
			ID   int64  `json:"id"`
			Slug string `json:"slug"`
			Name string `json:"name"`
		} `json:"group"`
		Account struct {
			DisplayName string `json:"displayName"`
			Email       string `json:"email"`
		} `json:"account"`
	}
	if err := json.Unmarshal(raw, &a); err != nil || a.ServerURL == "" || a.DeviceToken == "" || a.DeviceID == "" {
		return nil, errOf("BAD_ARGS", "adopt_device 参数不完整")
	}
	if err := c.st.Update(func(s *state.State) {
		s.ServerURL = a.ServerURL
		s.DeviceID = a.DeviceID
		s.DeviceToken = a.DeviceToken
		s.SyncEnabled = a.SyncEnabled
		s.InitialApplyConfirmed = false
		s.Account = &state.Account{DisplayName: a.Account.DisplayName, Email: a.Account.Email}
		s.Group = &state.Group{ID: a.Group.ID, Slug: a.Group.Slug, Name: a.Group.Name}
		// 换设备/账号 → 公告缓存与去重集作废
		s.Announcements = nil
		s.AnnouncementsEtag = ""
		s.ShownAnnouncementIDs = nil
	}); err != nil {
		return nil, errOf("STATE_WRITE_FAILED", err.Error())
	}
	c.rebuildAPI(a.ServerURL)
	c.authInvalid, c.configAvailable, c.lastError = false, false, ""
	c.log.Info("已接管设备令牌", "deviceId", a.DeviceID, "group", a.Group.Slug, "tokenLen", len(a.DeviceToken))
	// 幂等复用设备行场景：恢复服务端已有绑定（尽力而为）
	ctx, cancel := ctx30()
	defer cancel()
	if profiles, err := c.api.ListProfiles(ctx); err == nil {
		c.st.Update(func(s *state.State) {
			s.Bindings = nil
			for _, p := range profiles {
				if p.Bound {
					s.Bindings = append(s.Bindings, state.Binding{ProfileID: p.ID, Tool: "claude", Name: p.Name, Slug: p.Slug})
				}
			}
		})
	} else {
		c.log.Warn("恢复既有绑定失败（不阻塞）", "err", err.Error())
	}
	if c.waker != nil {
		c.waker.Wake()
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdListGroups() (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	ctx, cancel := ctx30()
	defer cancel()
	groups, err := c.api.ListGroups(ctx)
	if err != nil {
		return nil, errOf("HUB_ERROR", err.Error())
	}
	return map[string]any{"groups": groups}, nil
}

func (c *Core) cmdListProfiles() (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	ctx, cancel := ctx30()
	defer cancel()
	profiles, err := c.api.ListProfiles(ctx)
	if err != nil {
		return nil, errOf("HUB_ERROR", err.Error())
	}
	return map[string]any{"profiles": profiles}, nil
}

func (c *Core) cmdSetGroup(raw json.RawMessage) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	var a struct {
		GroupID int64 `json:"groupId"`
	}
	if json.Unmarshal(raw, &a) != nil || a.GroupID <= 0 {
		return nil, errOf("BAD_ARGS", "缺少 groupId")
	}
	ctx, cancel := ctx30()
	defer cancel()
	g, err := c.api.SetGroup(ctx, a.GroupID)
	if err != nil {
		return nil, errOf("HUB_ERROR", err.Error())
	}
	c.st.Update(func(s *state.State) {
		s.Group = &state.Group{ID: g.ID, Slug: g.Slug, Name: g.Name}
		s.Bindings = nil
		s.LastApply.Groups = map[string]state.RegionApplied{}
		s.PendingScopes = map[string][]string{}
		s.ProfileProjects = map[string][]state.Project{}
		s.LastSeenEtag = "" // 组变 → 复合 ETag 锚点失效，下一轮取全量
		// 组变 → 公告可见集全换，缓存与去重集一并作废
		s.Announcements = nil
		s.AnnouncementsEtag = ""
		s.ShownAnnouncementIDs = nil
	})
	c.mapping = map[int64]bool{}
	c.configAvailable = false
	c.log.Info("已切换归属组（服务端已清空全部绑定）", "groupId", g.ID, "slug", g.Slug)
	if c.waker != nil {
		c.waker.Wake()
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdEnableBinding(raw json.RawMessage) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	var a struct {
		ProfileID int64 `json:"profileId"`
	}
	if json.Unmarshal(raw, &a) != nil || a.ProfileID <= 0 {
		return nil, errOf("BAD_ARGS", "缺少 profileId")
	}
	ctx, cancel := ctx30()
	defer cancel()
	bindings, err := c.api.AddBinding(ctx, a.ProfileID)
	if err != nil {
		return nil, errOf("HUB_ERROR", err.Error())
	}
	c.st.Update(func(s *state.State) {
		s.Bindings = nil
		for _, b := range bindings {
			s.Bindings = append(s.Bindings, state.Binding{ProfileID: b.ProfileID, Tool: b.Tool, Name: b.ProfileName, Slug: b.ProfileSlug})
		}
	})
	c.mapping[a.ProfileID] = true
	// 强制拉一次 config 抓项目清单（check：不取 token、不落盘）
	resp, _, err := c.api.Config(ctx, hubapiConfigCheckForce())
	name, slug := "", ""
	for _, b := range bindings {
		if b.ProfileID == a.ProfileID {
			name, slug = b.ProfileName, b.ProfileSlug
		}
	}
	projects := []SnapProject{} // 非 nil：JSON 序列化须为 []，TS 侧按数组消费
	paused := true
	if err != nil {
		c.log.Warn("抓取项目清单失败", "profileId", a.ProfileID, "err", err.Error())
	} else {
		c.ingestLocked(resp)
		for _, g := range resp.Groups {
			if g.ProfileID == a.ProfileID {
				paused = false
				for _, p := range g.Projects {
					projects = append(projects, SnapProject{Slug: p.Slug, Name: p.Name, TargetHint: p.TargetHint, Enabled: p.Enabled})
				}
			}
		}
	}
	c.emitStateLocked()
	return map[string]any{"profileId": a.ProfileID, "name": name, "slug": slug,
		"projects": projects, "distributionPaused": paused}, nil
}

func (c *Core) validatePathsLocked(pid int64, slug string, paths []string) *stdio.Error {
	if len(paths) == 0 {
		return errOf("PATHS_REQUIRED", "每个启用项目必须映射至少 1 个文件夹")
	}
	st := c.st.Get()
	seen := map[string]bool{}
	for _, p := range paths {
		if !strings.HasPrefix(p, "/") {
			return errOf("PATH_NOT_WSL", "必须是 WSL 侧绝对路径（/home/... 或 /mnt/...）: "+p)
		}
		if seen[p] {
			return errOf("PATH_DUPLICATE", "重复的文件夹: "+p)
		}
		seen[p] = true
		selfKey := state.PathKey(pid, slug)
		for key, existing := range st.ProjectPaths {
			if key == selfKey {
				continue
			}
			for _, e := range existing {
				if e == p {
					return errOf("PATH_TAKEN", "文件夹已归属其他配置集×项目（"+key+"）: "+p)
				}
			}
		}
	}
	return nil
}

func (c *Core) cmdCommitBindingPaths(raw json.RawMessage) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	var a struct {
		ProfileID    int64               `json:"profileId"`
		ProjectPaths map[string][]string `json:"projectPaths"`
	}
	if json.Unmarshal(raw, &a) != nil || a.ProfileID <= 0 {
		return nil, errOf("BAD_ARGS", "参数不完整")
	}
	st := c.st.Get()
	bound := false
	for _, b := range st.Bindings {
		if b.ProfileID == a.ProfileID {
			bound = true
		}
	}
	if !bound {
		return nil, errOf("NOT_BOUND", "该配置集未启用")
	}
	for _, p := range st.ProfileProjects[pidKey(a.ProfileID)] {
		if !p.Enabled {
			continue
		}
		if e := c.validatePathsLocked(a.ProfileID, p.Slug, a.ProjectPaths[p.Slug]); e != nil {
			return nil, e
		}
	}
	c.st.Update(func(s *state.State) {
		for slug, paths := range a.ProjectPaths {
			s.ProjectPaths[state.PathKey(a.ProfileID, slug)] = paths
		}
	})
	delete(c.mapping, a.ProfileID)
	st = c.st.Get()
	if st.SyncEnabled && st.InitialApplyConfirmed {
		if err := c.forceApplyLocked(&a.ProfileID); err != nil {
			c.log.Warn("启用后立即落盘失败", "err", err.Error())
		}
	} else if !c.configAvailable {
		c.configAvailable = true
		c.emit("config_available", map[string]any{})
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdRemoveBinding(raw json.RawMessage, cmd string) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	var a struct {
		ProfileID int64 `json:"profileId"`
	}
	if json.Unmarshal(raw, &a) != nil || a.ProfileID <= 0 {
		return nil, errOf("BAD_ARGS", "缺少 profileId")
	}
	ctx, cancel := ctx30()
	defer cancel()
	bindings, err := c.api.RemoveBinding(ctx, a.ProfileID)
	if err != nil {
		return nil, errOf("HUB_ERROR", err.Error())
	}
	c.st.Update(func(s *state.State) {
		s.Bindings = nil
		for _, b := range bindings {
			s.Bindings = append(s.Bindings, state.Binding{ProfileID: b.ProfileID, Tool: b.Tool, Name: b.ProfileName, Slug: b.ProfileSlug})
		}
		delete(s.LastApply.Groups, pidKey(a.ProfileID))
		delete(s.PendingScopes, pidKey(a.ProfileID))
		delete(s.ProfileProjects, pidKey(a.ProfileID))
	})
	delete(c.mapping, a.ProfileID)
	c.log.Info("绑定已移除（本地文件保留）", "cmd", cmd, "profileId", a.ProfileID)
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdSetProjectPaths(raw json.RawMessage) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	var a struct {
		ProfileID int64    `json:"profileId"`
		Slug      string   `json:"slug"`
		Paths     []string `json:"paths"`
	}
	if json.Unmarshal(raw, &a) != nil || a.ProfileID <= 0 || a.Slug == "" {
		return nil, errOf("BAD_ARGS", "参数不完整")
	}
	if e := c.validatePathsLocked(a.ProfileID, a.Slug, a.Paths); e != nil {
		return nil, e
	}
	st := c.st.Get()
	old := st.ProjectPaths[state.PathKey(a.ProfileID, a.Slug)]
	oldSet := map[string]bool{}
	for _, p := range old {
		oldSet[p] = true
	}
	added := false
	for _, p := range a.Paths {
		if !oldSet[p] {
			added = true
		}
	}
	wasPending := false
	for _, s := range st.PendingScopes[pidKey(a.ProfileID)] {
		if s == a.Slug {
			wasPending = true
		}
	}
	c.st.Update(func(s *state.State) {
		s.ProjectPaths[state.PathKey(a.ProfileID, a.Slug)] = a.Paths
	})
	if added || wasPending {
		st = c.st.Get()
		if st.SyncEnabled && st.InitialApplyConfirmed {
			if err := c.forceApplyLocked(&a.ProfileID); err != nil {
				c.log.Warn("补落失败", "err", err.Error())
			}
		} else if !c.configAvailable {
			c.configAvailable = true
			c.emit("config_available", map[string]any{})
		}
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdSetSync(raw json.RawMessage) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	var a struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.Unmarshal(raw, &a); err != nil {
		return nil, errOf("BAD_ARGS", "缺少 enabled")
	}
	ctx, cancel := ctx30()
	defer cancel()
	if err := c.api.SetSync(ctx, a.Enabled); err != nil {
		return nil, errOf("HUB_ERROR", err.Error())
	}
	c.st.Update(func(s *state.State) { s.SyncEnabled = a.Enabled })
	st := c.st.Get()
	if a.Enabled && c.configAvailable && st.InitialApplyConfirmed {
		if err := c.forceApplyLocked(nil); err != nil {
			c.log.Warn("开关开启后补落失败", "err", err.Error())
		}
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdApplyNow(raw json.RawMessage) (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	if !c.st.Get().InitialApplyConfirmed {
		return nil, errOf("NOT_CONFIRMED", "请先确认应用初始配置")
	}
	var a struct {
		ProfileID *int64 `json:"profileId"`
	}
	json.Unmarshal(raw, &a)
	if err := c.forceApplyLocked(a.ProfileID); err != nil {
		return nil, errOf("APPLY_FAILED", err.Error())
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdConfirmInitialApply() (any, *stdio.Error) {
	if e := c.requireLoggedInLocked(); e != nil {
		return nil, e
	}
	c.st.Update(func(s *state.State) { s.InitialApplyConfirmed = true })
	if err := c.forceApplyLocked(nil); err != nil {
		c.log.Warn("首次落盘失败", "err", err.Error())
	}
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}

func (c *Core) cmdLogout() (any, *stdio.Error) {
	c.st.Update(func(s *state.State) {
		s.DeviceID = ""
		s.DeviceToken = ""
		s.Account = nil
		s.Group = nil
		s.Bindings = nil
		s.LastApply = state.LastApply{Groups: map[string]state.RegionApplied{}}
		s.PendingScopes = map[string][]string{}
		s.ProfileProjects = map[string][]state.Project{}
		s.LastSeenEtag = ""
		s.Announcements = nil
		s.AnnouncementsEtag = ""
		s.ShownAnnouncementIDs = nil
		// 保留 server_url 与 project_paths
	})
	c.authInvalid, c.configAvailable, c.offline = false, false, false
	c.lastError = ""
	c.mapping = map[int64]bool{}
	c.failedFolders = map[string]string{}
	c.log.Info("已退出登录，daemon 转空闲态保活")
	c.emitStateLocked()
	return c.snapshotLocked(), nil
}
