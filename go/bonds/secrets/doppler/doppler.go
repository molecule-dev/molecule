// Package doppler implements the Doppler secrets provider.
package doppler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

var (
	ErrToken = errors.New("doppler: token is required")
	ErrMap   = errors.New("doppler: invalid secret map")
)

const secretsPath = "/configs/config/secrets"
const defaultEndpoint = "https://api.doppler.com/v3"

type Config struct {
	Token                      string `json:"-"`
	BaseURL                    string `json:"-"`
	Project, Environment       string
	TTL, Timeout               time.Duration
	FallbackToEnv              *bool
	DisableEnvironmentFallback bool
	// ObserveFallback receives only the name of the operation whose live lookup failed.
	ObserveFallback func(operation string) `json:"-"`
	HTTP            httpclient.Client      `json:"-"`
	Clock           func() time.Time       `json:"-"`
}

func (Config) String() string     { return "Doppler secrets configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the service token needed by the Doppler bond.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{{Key: "DOPPLER_TOKEN", Description: "Doppler service token scoped to the application project config.",
		HelpURL: "https://dashboard.doppler.com/", Example: "dp.st...."}}
}

type Provider struct {
	wire       vendorwire.Transport
	token      string
	project    string
	config     string
	ttl        time.Duration
	fallback   bool
	observer   func(string)
	clock      func() time.Time
	mu         sync.Mutex
	cached     map[string]string
	expires    time.Time
	generation uint64
	denials    uint64
	denied     bool
}

var _ secrets.Mutable = (*Provider)(nil)
var _ secrets.Synchronizer = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	if cfg.BaseURL == "" {
		cfg.BaseURL = defaultEndpoint
	}
	if cfg.Token == "" && cfg.HTTP == nil && strings.TrimRight(cfg.BaseURL, "/") == defaultEndpoint {
		cfg.Token = os.Getenv("DOPPLER_TOKEN")
	}
	if strings.ContainsAny(cfg.Token, "\x00\r\n") || cfg.TTL < 0 {
		return nil, errors.New("doppler: invalid provider configuration")
	}
	if cfg.HTTP == nil {
		client, err := nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: cfg.Timeout, MaxResponseBytes: 4 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
		cfg.HTTP = client
	}
	wire, err := vendorwire.New(cfg.BaseURL, cfg.Timeout, cfg.HTTP)
	if err != nil {
		return nil, err
	}
	if cfg.TTL == 0 {
		cfg.TTL = time.Minute
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	fallback := true
	if cfg.FallbackToEnv != nil {
		fallback = *cfg.FallbackToEnv
	} else {
		switch strings.ToLower(os.Getenv("DOPPLER_FALLBACK_TO_ENV")) {
		case "false", "0", "no", "off":
			fallback = false
		}
	}
	return &Provider{wire: wire, token: cfg.Token, project: cfg.Project, config: cfg.Environment, ttl: cfg.TTL,
		fallback: fallback && !cfg.DisableEnvironmentFallback, observer: cfg.ObserveFallback, clock: cfg.Clock}, nil
}

func (*Provider) Name() string       { return "doppler" }
func (*Provider) String() string     { return "doppler secrets provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) Get(ctx context.Context, key string) (string, bool, error) {
	values, err := p.get(ctx, []string{key}, "get")
	value, ok := values[key]
	return value, ok, err
}

func (p *Provider) GetMany(ctx context.Context, keys []string) (map[string]string, error) {
	return p.get(ctx, keys, "getMany")
}

func (p *Provider) get(ctx context.Context, keys []string, operation string) (map[string]string, error) {
	for _, key := range keys {
		if !secrets.ValidKey(key) {
			return nil, secrets.ErrInvalidName
		}
	}
	if len(keys) == 0 {
		return map[string]string{}, nil
	}
	values, err := p.fetch(ctx)
	if err == nil {
		return subset(keys, values), nil
	}
	if !p.fallback || errors.Is(err, secrets.ErrDenied) || ctx.Err() != nil {
		return nil, err
	}
	p.mu.Lock()
	if p.denied {
		p.mu.Unlock()
		return nil, secrets.ErrDenied
	}
	result := secrets.Environment(keys)
	p.mu.Unlock()
	if p.observer != nil {
		p.observer(operation)
	}
	return result, nil
}

func (p *Provider) Available(ctx context.Context) bool {
	return p.Probe(ctx) == nil
}

// Probe checks authorization through the names-only API and discards the reply.
func (p *Provider) Probe(ctx context.Context) error {
	p.mu.Lock()
	generation := p.denials
	p.mu.Unlock()
	_, err := p.request(ctx, generation, httpclient.Request{Method: http.MethodGet, URL: secretsPath + "/names", Query: p.scope()})
	return err
}

func (p *Provider) Set(ctx context.Context, key, value string) error {
	if !secrets.ValidKey(key) {
		return secrets.ErrInvalidName
	}
	body := struct {
		Project string            `json:"project,omitempty"`
		Config  string            `json:"config,omitempty"`
		Secrets map[string]string `json:"secrets"`
	}{p.project, p.config, map[string]string{key: value}}
	p.mu.Lock()
	denials := p.denials
	p.mu.Unlock()
	response, err := p.request(ctx, denials, httpclient.Request{Method: http.MethodPost, URL: secretsPath, Body: body})
	if response.Status >= 200 && response.Status < 300 {
		p.mu.Lock()
		p.cached = nil
		p.generation++
		p.mu.Unlock()
	}
	return err
}

func (p *Provider) Delete(ctx context.Context, key string) error { return p.Set(ctx, key, "") }

func (p *Provider) SyncToEnv(ctx context.Context, keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	values, err := p.fetch(ctx)
	if err != nil {
		return err
	}
	return secrets.WriteEnvironment(keys, values)
}

func (p *Provider) fetch(ctx context.Context) (map[string]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.Lock()
	if !p.denied && p.cached != nil && p.clock().Before(p.expires) {
		cached := p.cached
		p.mu.Unlock()
		return cached, nil
	}
	generation, denials := p.generation, p.denials
	p.mu.Unlock()
	query := p.scope()
	query.Set("format", "json")
	response, err := p.request(ctx, denials, httpclient.Request{Method: http.MethodGet, URL: secretsPath + "/download", Query: query})
	if err != nil {
		return nil, err
	}
	var values map[string]*string
	if json.Unmarshal(response.Body, &values) != nil || values == nil {
		return nil, ErrMap
	}
	next := make(map[string]string, len(values))
	for key, value := range values {
		if value == nil {
			return nil, ErrMap
		}
		next[key] = *value
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if denials != p.denials {
		return nil, secrets.ErrDenied
	}
	if generation == p.generation {
		p.cached, p.expires = next, p.clock().Add(p.ttl)
	}
	return next, nil
}

func (p *Provider) request(ctx context.Context, observed uint64, request httpclient.Request) (httpclient.Response, error) {
	if p.token == "" {
		return httpclient.Response{}, ErrToken
	}
	request.Header = http.Header{"Authorization": {"Bearer " + p.token}, "Accept": {"application/json"}}
	response, err := p.wire.Do(ctx, request)
	p.mu.Lock()
	defer p.mu.Unlock()
	if response.Status == 401 || response.Status == 403 {
		p.denied = true
		p.denials++
		p.cached = nil
		return response, secrets.ErrDenied
	}
	if observed != p.denials || err != nil && p.denied {
		return response, secrets.ErrDenied
	}
	if err == nil {
		p.denied = false
	}
	return response, err
}

func (p *Provider) scope() url.Values {
	query := make(url.Values)
	if p.project != "" {
		query.Set("project", p.project)
	}
	if p.config != "" {
		query.Set("config", p.config)
	}
	return query
}

func subset(keys []string, values map[string]string) map[string]string {
	result := make(map[string]string, len(keys))
	for _, key := range keys {
		if value, ok := values[key]; ok {
			result[key] = value
		}
	}
	return result
}
