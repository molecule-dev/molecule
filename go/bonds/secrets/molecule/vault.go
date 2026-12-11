// Package molecule implements app-scoped reads and updates for the Molecule vault.
package molecule

import (
	"container/list"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const cacheLimit = 1024
const defaultVaultURL = "https://api.molecule.dev/v1/vault"

var (
	ErrToken    = errors.New("molecule vault: token is required")
	ErrResponse = errors.New("molecule vault: invalid secret response")
	ErrChanged  = errors.New("molecule vault: secrets changed during the request")
)

type Config struct {
	Token                      string `json:"-"`
	AppID                      string `json:"-"`
	BaseURL                    string `json:"-"`
	TTL, Timeout               time.Duration
	DisableStale               bool
	DisableEnvironmentFallback bool
	// ObserveFallback receives only the type of fallback used.
	ObserveFallback func(string)      `json:"-"`
	HTTP            httpclient.Client `json:"-"`
	Clock           func() time.Time  `json:"-"`
}

func (Config) String() string     { return "Molecule vault configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the app-scoped vault credentials.
func SecretDefinitions() []secrets.Definition {
	optional, endpoint := false, defaultVaultURL
	return []secrets.Definition{
		{Key: "MOLECULE_VAULT_TOKEN", Description: "molecule.dev vault token provisioned in the application sandbox."},
		{Key: "MOLECULE_APP_ID", Description: "molecule.dev app ID provisioned in the application sandbox."},
		{Key: "MOLECULE_VAULT_URL", Description: "molecule.dev vault endpoint for the application sandbox.", Required: &optional, Default: &endpoint},
	}
}

type entry struct {
	key, value string
	present    bool
	checked    time.Time
}

type Provider struct {
	wire       vendorwire.Transport
	token      string
	app        string
	ttl        time.Duration
	stale      bool
	fallback   bool
	observer   func(string)
	clock      func() time.Time
	mu         sync.Mutex
	entries    map[string]*list.Element
	order      list.List
	generation uint64
	denials    uint64
	denied     bool
}

var _ secrets.Mutable = (*Provider)(nil)
var _ secrets.Synchronizer = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	configuredURL := strings.TrimRight(os.Getenv("MOLECULE_VAULT_URL"), "/")
	if configuredURL == "" {
		configuredURL = defaultVaultURL
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = configuredURL
	}
	if cfg.HTTP == nil && strings.TrimRight(cfg.BaseURL, "/") == configuredURL {
		appID := os.Getenv("MOLECULE_APP_ID")
		if cfg.AppID == "" {
			cfg.AppID = appID
		}
		if cfg.Token == "" && cfg.AppID == appID {
			cfg.Token = os.Getenv("MOLECULE_VAULT_TOKEN")
		}
	}
	if strings.ContainsAny(cfg.Token+cfg.AppID, "\x00\r\n") || cfg.TTL < 0 {
		return nil, errors.New("molecule vault: invalid configuration")
	}
	if cfg.HTTP == nil {
		var err error
		cfg.HTTP, err = nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: cfg.Timeout, MaxResponseBytes: 4 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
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
	return &Provider{wire: wire, token: cfg.Token, app: cfg.AppID, ttl: cfg.TTL, stale: !cfg.DisableStale, fallback: !cfg.DisableEnvironmentFallback,
		observer: cfg.ObserveFallback, clock: cfg.Clock, entries: make(map[string]*list.Element)}, nil
}

func (*Provider) Name() string       { return "molecule" }
func (*Provider) String() string     { return "Molecule vault provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) Get(ctx context.Context, key string) (string, bool, error) {
	values, err := p.GetMany(ctx, []string{key})
	value, ok := values[key]
	return value, ok, err
}

func (p *Provider) GetMany(ctx context.Context, keys []string) (map[string]string, error) {
	return p.resolve(ctx, keys, true)
}

func (p *Provider) resolve(ctx context.Context, keys []string, allowFallback bool) (map[string]string, error) {
	wanted, err := distinct(keys)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(wanted) == 0 {
		return map[string]string{}, nil
	}
	for range 3 {
		p.mu.Lock()
		values, fresh, _ := p.cached(wanted, p.clock())
		generation, denials := p.generation, p.denials
		if !p.denied && fresh {
			p.mu.Unlock()
			return values, nil
		}
		p.mu.Unlock()
		read, err := p.download(ctx, wanted, denials)
		p.mu.Lock()
		if p.denials != denials || p.denied {
			p.mu.Unlock()
			return nil, secrets.ErrDenied
		}
		if generation != p.generation {
			p.mu.Unlock()
			continue
		}
		if err == nil {
			p.remember(wanted, read, p.clock())
			p.mu.Unlock()
			return read, nil
		}
		if ctx.Err() != nil || !allowFallback {
			p.mu.Unlock()
			return nil, err
		}
		values, source := p.onFailure(wanted)
		p.mu.Unlock()
		if source == "" {
			return nil, err
		}
		if p.observer != nil {
			p.observer(source)
		}
		return values, nil
	}
	return nil, ErrChanged
}

func (p *Provider) Available(ctx context.Context) bool {
	p.mu.Lock()
	denials := p.denials
	p.mu.Unlock()
	_, err := p.download(ctx, []string{"GO_VAULT_HEALTH_PROBE"}, denials)
	return err == nil
}

func (p *Provider) Set(ctx context.Context, key, value string) error {
	return p.update(ctx, http.MethodPut, key, struct {
		Value string `json:"value"`
	}{Value: value})
}

func (p *Provider) Delete(ctx context.Context, key string) error {
	return p.update(ctx, http.MethodDelete, key, nil)
}

func (p *Provider) SyncToEnv(ctx context.Context, keys []string) error {
	values, err := p.resolve(ctx, keys, false)
	if err != nil {
		return err
	}
	return secrets.WriteEnvironment(keys, values)
}

func (p *Provider) update(ctx context.Context, method, key string, body any) error {
	if !secrets.ValidKey(key) || len(key) > 256 {
		return secrets.ErrInvalidName
	}
	p.mu.Lock()
	denials := p.denials
	p.mu.Unlock()
	response, err := p.request(ctx, denials, httpclient.Request{Method: method, URL: "/secrets/" + key, Body: body})
	if response.Status >= 200 && response.Status < 300 {
		p.mu.Lock()
		p.invalidate()
		p.mu.Unlock()
	}
	return err
}

func (p *Provider) download(ctx context.Context, keys []string, denials uint64) (map[string]string, error) {
	values := make(map[string]string, len(keys))
	for block := range slices.Chunk(keys, 32) {
		response, err := p.request(ctx, denials, httpclient.Request{Method: http.MethodGet, URL: "/secrets", Query: url.Values{"keys": {strings.Join(block, ",")}}})
		if err != nil {
			return nil, err
		}
		var raw map[string]json.RawMessage
		if json.Unmarshal(response.Body, &raw) != nil || raw == nil {
			return nil, ErrResponse
		}
		for _, key := range block {
			if data, present := raw[key]; present {
				var value *string
				if json.Unmarshal(data, &value) != nil || value == nil {
					return nil, ErrResponse
				}
				values[key] = *value
			}
		}
	}
	return values, nil
}

func (p *Provider) request(ctx context.Context, denials uint64, request httpclient.Request) (httpclient.Response, error) {
	if p.token == "" {
		return httpclient.Response{}, ErrToken
	}
	request.Header = http.Header{"Authorization": {"Bearer " + p.token}, "Accept": {"application/json"}}
	if p.app != "" {
		request.Header.Set("X-Molecule-App-Id", p.app)
	}
	response, err := p.wire.Do(ctx, request)
	p.mu.Lock()
	defer p.mu.Unlock()
	if response.Status == 401 || response.Status == 403 {
		p.denied = true
		p.denials++
		p.invalidate()
		return response, secrets.ErrDenied
	}
	if denials != p.denials || p.denied && err != nil {
		return response, secrets.ErrDenied
	}
	if err == nil {
		p.denied = false
	}
	return response, err
}

func (p *Provider) cached(keys []string, now time.Time) (map[string]string, bool, bool) {
	values := make(map[string]string, len(keys))
	fresh, exists := true, false
	for _, key := range keys {
		item := p.entries[key]
		if item == nil {
			fresh = false
			continue
		}
		p.order.MoveToFront(item)
		state := item.Value.(entry)
		exists = true
		fresh = fresh && now.Sub(state.checked) < p.ttl
		if state.present {
			values[key] = state.value
		}
	}
	return values, fresh, exists
}

func (p *Provider) onFailure(keys []string) (map[string]string, string) {
	values, _, cached := p.cached(keys, p.clock())
	if p.stale && cached {
		if p.fallback {
			for key, value := range secrets.Environment(keys) {
				if p.entries[key] == nil {
					values[key] = value
				}
			}
		}
		return values, "stale cache"
	}
	if p.fallback {
		return secrets.Environment(keys), "environment"
	}
	return nil, ""
}

func (p *Provider) remember(keys []string, values map[string]string, now time.Time) {
	for _, key := range keys {
		value, present := values[key]
		if old := p.entries[key]; old != nil {
			p.order.Remove(old)
		}
		p.entries[key] = p.order.PushFront(entry{key: key, value: value, present: present, checked: now})
		if p.order.Len() > cacheLimit {
			old := p.order.Back()
			delete(p.entries, old.Value.(entry).key)
			p.order.Remove(old)
		}
	}
}

func (p *Provider) invalidate() {
	clear(p.entries)
	p.order.Init()
	p.generation++
}

func distinct(keys []string) ([]string, error) {
	seen := make(map[string]bool, len(keys))
	ordered := make([]string, 0, len(keys))
	for _, key := range keys {
		if !secrets.ValidKey(key) || len(key) > 256 {
			return nil, secrets.ErrInvalidName
		}
		if !seen[key] {
			seen[key] = true
			ordered = append(ordered, key)
		}
	}
	return ordered, nil
}
