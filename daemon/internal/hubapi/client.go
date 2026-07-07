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

// Announcements 短拉本组 active 公告集（块五 D1：与 config 各自 ETag）。
// 与 Settings 同款：真 HTTP 头 If-None-Match；etag 以响应体为准（与 ETag 头同值）。
func (c *Client) Announcements(ctx context.Context, etag string) (*AnnouncementsResponse, bool, error) {
	u := *c.base
	u.Path = "/api/device/announcements"
	cctx, cancel := context.WithTimeout(ctx, stdTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, false, err
	}
	if t := c.token(); t != "" {
		req.Header.Set("Authorization", "Bearer "+t)
	}
	if etag != "" {
		req.Header.Set("If-None-Match", etag)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotModified {
		return nil, true, nil
	}
	if resp.StatusCode >= 400 {
		return nil, false, &APIError{Status: resp.StatusCode, Code: "ANNOUNCEMENTS_FAILED", Message: resp.Status}
	}
	var out AnnouncementsResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, false, err
	}
	return &out, false, nil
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
