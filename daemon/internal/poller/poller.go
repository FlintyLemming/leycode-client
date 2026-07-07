// Package poller 实现长轮询循环（spec §7.1 / 块四 §6.1-§6.2）。
// 关键：轮询不受同步开关影响（intent 决定是否取 token / 是否落盘由 Hooks 定）。
package poller

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"leycode-daemon/internal/hubapi"
)

type Hooks interface {
	PollInfo() (loggedIn, authInvalid bool, etag, intent string)
	OnSettings(hubapi.ClientSettings)
	HandlePayload(resp *hubapi.ConfigResponse, intent string)
	OnAuthInvalid(message string)
	OnNetError(message string, consecutive int)
	OnRecovered()
	// 公告短拉（块五 D1：每轮 config 返回后顺带一次，与 config 各自 ETag）
	AnnouncementsEtag() string
	OnAnnouncements(resp *hubapi.AnnouncementsResponse)
}

var defaultSettings = hubapi.ClientSettings{LongPollWait: 25, EtagEnabled: true, FailureRollback: true}

type Poller struct {
	api   func() *hubapi.Client
	hooks Hooks
	log   *slog.Logger

	BackoffBase time.Duration
	MinCycle    time.Duration

	settings     hubapi.ClientSettings
	settingsEtag string
	settingsAt   time.Time

	wake chan struct{}
	stop chan struct{}
}

func New(api func() *hubapi.Client, hooks Hooks, log *slog.Logger) *Poller {
	return &Poller{
		api: api, hooks: hooks, log: log,
		BackoffBase: time.Second, MinCycle: time.Second,
		settings: defaultSettings,
		wake:     make(chan struct{}, 1),
		stop:     make(chan struct{}),
	}
}

func (p *Poller) Wake() {
	select {
	case p.wake <- struct{}{}:
	default:
	}
}

func (p *Poller) Stop() { close(p.stop) }

func (p *Poller) refreshSettings(api *hubapi.Client) {
	if time.Since(p.settingsAt) < 10*time.Minute {
		return
	}
	s, etag, notMod, err := api.Settings(context.Background(), p.settingsEtag)
	p.settingsAt = time.Now()
	if err != nil {
		p.log.Warn("获取分发参数失败，沿用当前值", "err", err.Error(), "current", p.settings)
		return
	}
	if notMod {
		return
	}
	p.settings, p.settingsEtag = *s, etag
	p.hooks.OnSettings(p.settings)
	p.log.Info("分发参数已更新", "longPollWait", s.LongPollWait, "etagEnabled", s.EtagEnabled, "failureRollback", s.FailureRollback)
}

// fetchAnnouncements 是尽力而为的旁路：失败只记日志，不计入 config 的连败/离线判定；
// 鉴权失效也交由 config 主路径驱动重登录。
func (p *Poller) fetchAnnouncements(api *hubapi.Client) {
	etag := ""
	if p.settings.EtagEnabled {
		etag = p.hooks.AnnouncementsEtag()
	}
	resp, notMod, err := api.Announcements(context.Background(), etag)
	if err != nil {
		p.log.Warn("公告短拉失败（下一轮再试）", "err", err.Error())
		return
	}
	if notMod {
		return
	}
	p.hooks.OnAnnouncements(resp)
}

func (p *Poller) backoff(n int) time.Duration {
	d := p.BackoffBase
	for i := 1; i < n; i++ {
		d *= 2
		if d >= 60*time.Second {
			return 60 * time.Second
		}
	}
	return d
}

func (p *Poller) sleep(d time.Duration) bool { // false = 收到 stop
	select {
	case <-time.After(d):
		return true
	case <-p.wake:
		return true
	case <-p.stop:
		return false
	}
}

func (p *Poller) Run() {
	consecutive := 0
	for {
		select {
		case <-p.stop:
			return
		default:
		}
		loggedIn, authInvalid, etag, intent := p.hooks.PollInfo()
		if !loggedIn || authInvalid {
			select { // 停轮询，等待状态变化
			case <-p.wake:
				continue
			case <-p.stop:
				return
			}
		}
		api := p.api()
		if api == nil {
			if !p.sleep(time.Second) {
				return
			}
			continue
		}
		p.refreshSettings(api)
		start := time.Now()
		q := hubapi.ConfigQuery{Wait: p.settings.LongPollWait, Intent: intent}
		if p.settings.EtagEnabled && etag != "" {
			q.IfNoneMatch = etag
		}
		p.log.Debug("长轮询", "intent", intent, "hasEtag", q.IfNoneMatch != "", "wait", q.Wait)
		resp, notMod, err := api.Config(context.Background(), q)
		switch {
		case err != nil:
			var ae *hubapi.APIError
			if errors.As(err, &ae) && ae.AuthFailed() {
				p.log.Warn("成员门控拒绝，停轮询待重登录", "status", ae.Status, "code", ae.Code)
				p.hooks.OnAuthInvalid(ae.Message)
				continue
			}
			consecutive++
			p.hooks.OnNetError(err.Error(), consecutive)
			if !p.sleep(p.backoff(consecutive)) {
				return
			}
			continue
		case notMod:
			// 304 → 下一轮
		default:
			p.hooks.HandlePayload(resp, intent)
		}
		p.fetchAnnouncements(api)
		if consecutive > 0 {
			consecutive = 0
			p.hooks.OnRecovered()
		}
		if el := time.Since(start); el < p.MinCycle {
			if !p.sleep(p.MinCycle - el) {
				return
			}
		}
	}
}
