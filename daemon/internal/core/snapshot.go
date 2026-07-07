package core

import (
	"leycode-daemon/internal/state"
)

type SnapAccount struct {
	DisplayName string `json:"displayName"`
	Email       string `json:"email"`
}

type SnapGroup struct {
	ID   int64  `json:"id"`
	Slug string `json:"slug"`
	Name string `json:"name"`
}

type SnapBinding struct {
	ProfileID int64  `json:"profileId"`
	Tool      string `json:"tool"`
	Name      string `json:"name"`
	Slug      string `json:"slug"`
}

type SnapProject struct {
	Slug       string `json:"slug"`
	Name       string `json:"name"`
	TargetHint string `json:"targetHint"`
	Enabled    bool   `json:"enabled"`
}

type SnapApplied struct {
	RevisionID *int64 `json:"revisionId"`
	Checksum   string `json:"checksum"`
	AppliedAt  string `json:"appliedAt"`
}

type SnapAnnouncement struct {
	ID          int64   `json:"id"`
	Level       string  `json:"level"`
	Title       string  `json:"title"`
	Body        string  `json:"body"`
	PublishedAt string  `json:"publishedAt"`
	ExpiresAt   *string `json:"expiresAt"`
}

type SnapLastApply struct {
	Base   *SnapApplied           `json:"base"`
	Groups map[string]SnapApplied `json:"groups"`
}

type Snapshot struct {
	DaemonVersion         string                   `json:"daemonVersion"`
	LoggedIn              bool                     `json:"loggedIn"`
	ServerURL             string                   `json:"serverUrl"`
	DeviceID              string                   `json:"deviceId"`
	Account               *SnapAccount             `json:"account"`
	Group                 *SnapGroup               `json:"group"`
	SyncEnabled           bool                     `json:"syncEnabled"`
	InitialApplyConfirmed bool                     `json:"initialApplyConfirmed"`
	Bindings              []SnapBinding            `json:"bindings"`
	ProjectPaths          map[string][]string      `json:"projectPaths"`
	ProfileProjects       map[string][]SnapProject `json:"profileProjects"`
	LastApply             SnapLastApply            `json:"lastApply"`
	PendingScopes         map[string][]string      `json:"pendingScopes"`
	FailedFolders         map[string]string        `json:"failedFolders"`
	MappingInProgress     []int64                  `json:"mappingInProgress"`
	Announcements         []SnapAnnouncement       `json:"announcements"`
	LastSeenEtag          string                   `json:"lastSeenEtag"`
	LastPollAt            string                   `json:"lastPollAt"`
	BasePending           bool                     `json:"basePending"`
	BaseDisabled          bool                     `json:"baseDisabled"`
	ConfigAvailable       bool                     `json:"configAvailable"`
	Offline               bool                     `json:"offline"`
	AuthInvalid           bool                     `json:"authInvalid"`
	LastError             string                   `json:"lastError"`
}

// snapshotLocked 组装快照；调用前须持有 c.mu。
func (c *Core) snapshotLocked() Snapshot {
	st := c.st.Get()
	snap := Snapshot{
		DaemonVersion:         c.version,
		LoggedIn:              st.DeviceToken != "",
		ServerURL:             st.ServerURL,
		DeviceID:              st.DeviceID,
		SyncEnabled:           st.SyncEnabled,
		InitialApplyConfirmed: st.InitialApplyConfirmed,
		Bindings:              []SnapBinding{},
		ProjectPaths:          st.ProjectPaths,
		ProfileProjects:       map[string][]SnapProject{},
		LastApply:             SnapLastApply{Groups: map[string]SnapApplied{}},
		Announcements:         []SnapAnnouncement{},
		PendingScopes:         st.PendingScopes,
		FailedFolders:         c.failedFolders,
		MappingInProgress:     []int64{},
		LastSeenEtag:          st.LastSeenEtag,
		LastPollAt:            st.LastPollAt,
		BasePending:           c.basePending,
		BaseDisabled:          c.baseDisabled,
		ConfigAvailable:       c.configAvailable,
		Offline:               c.offline,
		AuthInvalid:           c.authInvalid,
		LastError:             c.lastError,
	}
	if st.Account != nil {
		snap.Account = &SnapAccount{DisplayName: st.Account.DisplayName, Email: st.Account.Email}
	}
	if st.Group != nil {
		snap.Group = &SnapGroup{ID: st.Group.ID, Slug: st.Group.Slug, Name: st.Group.Name}
	}
	for _, b := range st.Bindings {
		snap.Bindings = append(snap.Bindings, SnapBinding{ProfileID: b.ProfileID, Tool: b.Tool, Name: b.Name, Slug: b.Slug})
	}
	for k, ps := range st.ProfileProjects {
		var out []SnapProject
		for _, p := range ps {
			out = append(out, SnapProject{Slug: p.Slug, Name: p.Name, TargetHint: p.TargetHint, Enabled: p.Enabled})
		}
		snap.ProfileProjects[k] = out
	}
	for _, a := range st.Announcements {
		snap.Announcements = append(snap.Announcements, SnapAnnouncement{
			ID: a.ID, Level: a.Level, Title: a.Title, Body: a.Body,
			PublishedAt: a.PublishedAt, ExpiresAt: a.ExpiresAt,
		})
	}
	if st.LastApply.Base != nil {
		snap.LastApply.Base = &SnapApplied{RevisionID: st.LastApply.Base.RevisionID, Checksum: st.LastApply.Base.Checksum, AppliedAt: st.LastApply.Base.AppliedAt}
	}
	for k, a := range st.LastApply.Groups {
		snap.LastApply.Groups[k] = SnapApplied{RevisionID: a.RevisionID, Checksum: a.Checksum, AppliedAt: a.AppliedAt}
	}
	for pid := range c.mapping {
		snap.MappingInProgress = append(snap.MappingInProgress, pid)
	}
	return snap
}

func (c *Core) emitStateLocked() {
	c.emit("state_changed", map[string]any{"snapshot": c.snapshotLocked()})
}

func projectsToState(ps []SnapProject) []state.Project {
	var out []state.Project
	for _, p := range ps {
		out = append(out, state.Project{Slug: p.Slug, Name: p.Name, TargetHint: p.TargetHint, Enabled: p.Enabled})
	}
	return out
}
