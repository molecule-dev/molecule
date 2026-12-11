// Package analyticshttp sends analytics to an explicitly configured endpoint.
package analyticshttp

import (
	"context"
	"net/http"
	"os"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	URL      string
	Disabled bool
	Source   string
	Timeout  time.Duration
	Client   httpclient.Client
	OnError  func(error)
}

type Provider struct {
	wire    vendorwire.Endpoint
	enabled bool
	source  string
	onError func(error)
}

var _ analytics.Provider = (*Provider)(nil)
var _ analytics.GroupProvider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	provider := &Provider{source: config.Source, onError: config.OnError}
	if provider.source == "" {
		provider.source = "unknown"
	}
	if config.Disabled {
		return provider, nil
	}
	if config.URL == "" {
		config.URL = os.Getenv("MOLECULE_ANALYTICS_URL")
	}
	if config.URL == "" {
		return provider, nil
	}
	if config.Timeout == 0 {
		config.Timeout = 5 * time.Second
	}
	wire, err := vendorwire.NewEndpoint(config.URL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	provider.wire, provider.enabled = wire, true
	return provider, nil
}

func (p *Provider) Identify(ctx context.Context, user analytics.User) error {
	return p.emit(ctx, "identify", user)
}

func (p *Provider) Track(ctx context.Context, event analytics.Event) error {
	var timestamp *string
	if !event.Timestamp.IsZero() {
		formatted := event.Timestamp.UTC().Format("2006-01-02T15:04:05.000Z")
		timestamp = &formatted
	}
	return p.emit(ctx, "track", struct {
		analytics.Event
		Timestamp *string `json:"timestamp,omitempty"`
	}{event, timestamp})
}

func (p *Provider) Page(ctx context.Context, page analytics.PageView) error {
	return p.emit(ctx, "page", page)
}

func (p *Provider) Group(ctx context.Context, groupID string, traits analytics.Properties) error {
	return p.emit(ctx, "group", struct {
		ID     string               `json:"groupId"`
		Traits analytics.Properties `json:"traits,omitzero"`
	}{groupID, traits})
}

func (p *Provider) emit(ctx context.Context, kind string, event any) error {
	if !p.enabled {
		return nil
	}
	_, err := p.wire.Do(ctx, httpclient.Request{Method: http.MethodPost, Body: struct {
		Kind   string `json:"kind"`
		Source string `json:"source"`
		SentAt string `json:"sentAt"`
		Event  any    `json:"event"`
	}{kind, p.source, time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), event}})
	if err != nil && p.onError != nil {
		notify(p.onError, err)
	}
	return nil
}

func notify(observer func(error), failure error) {
	defer func() { _ = recover() }()
	observer(failure)
}
