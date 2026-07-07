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

// AnnouncementItem 对齐 hub DeviceAnnouncementItem（块五 §4.4：服务端已按 isActive + 定向过滤）。
type AnnouncementItem struct {
	ID          int64   `json:"id"`
	Level       string  `json:"level"` // info | warn | critical
	Title       string  `json:"title"`
	Body        string  `json:"body"`
	PublishedAt string  `json:"publishedAt"`
	ExpiresAt   *string `json:"expiresAt"`
}

type AnnouncementsResponse struct {
	Etag          string             `json:"etag"`
	Announcements []AnnouncementItem `json:"announcements"`
}

type ClientSettings struct {
	LongPollWait    int  `json:"longPollWait"`
	EtagEnabled     bool `json:"etagEnabled"`
	FailureRollback bool `json:"failureRollback"`
}
