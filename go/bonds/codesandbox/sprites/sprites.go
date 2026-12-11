// Package sprites opens lifetime-scoped Fly Sprites for project workspaces.
package sprites

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
	fly "github.com/superfly/sprites-go"
)

type NetworkRule struct {
	Domain string `json:"domain"`
	Action string `json:"action"`
}

type Config struct {
	Token                 string `json:"-"`
	BaseURL               string
	NamePrefix            string
	PublicURL             bool
	NetworkRules          []NetworkRule
	ExtraViteAllowedHosts []string
	ApplyPlatformEnv      bool
	EgressPropagation     *time.Duration
	EgressPollInterval    time.Duration
	Timeout               time.Duration
	HTTPClient            *http.Client
	WireClient            httpclient.Client
}

func (Config) String() string       { return "Fly Sprites configuration" }
func (cfg Config) GoString() string { return cfg.String() }

type Provider struct {
	config   Config
	wire     vendorwire.Transport
	endpoint url.URL
	exec     websocket.Dialer
}

var _ codesandbox.Provider = (*Provider)(nil)
var slug = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
var invalidSlug = regexp.MustCompile(`[^a-z0-9-]+`)
var envKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
var hostName = regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)

const projectTag = "mol-p-"
const expiryTag = "mol-t-"
const customTag = "mol-l-"

func New(cfg Config) (*Provider, error) {
	if cfg.Token == "" {
		cfg.Token = os.Getenv("SPRITE_TOKEN")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("SPRITES_API_URL")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://api.sprites.dev"
	}
	if cfg.NamePrefix == "" {
		cfg.NamePrefix = "mol-"
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 30 * time.Second
	}
	if cfg.Token == "" || strings.ContainsAny(cfg.Token, " \t\r\n\x00") {
		return nil, codesandbox.ErrNoProvider
	}
	if !slug.MatchString(cfg.NamePrefix) || !strings.HasSuffix(cfg.NamePrefix, "-") || len(cfg.NamePrefix) > 30 ||
		cfg.Timeout < time.Second || cfg.Timeout > 5*time.Minute || !validRules(cfg.NetworkRules) {
		return nil, codesandbox.ErrInput
	}
	endpoint, err := url.Parse(cfg.BaseURL)
	if err != nil || endpoint.Path != "" && endpoint.Path != "/" {
		return nil, codesandbox.ErrInput
	}
	cfg.NetworkRules = slices.Clone(cfg.NetworkRules)
	wire, err := vendorwire.New(cfg.BaseURL, cfg.Timeout, cfg.WireClient)
	if err != nil {
		return nil, codesandbox.ErrInput
	}
	dialer := *websocket.DefaultDialer
	dialer.HandshakeTimeout = cfg.Timeout
	if cfg.HTTPClient != nil {
		if transport, ok := cfg.HTTPClient.Transport.(*http.Transport); ok && transport != nil {
			dialer.Proxy = transport.Proxy
			dialer.NetDialContext = transport.DialContext
			dialer.NetDialTLSContext = transport.DialTLSContext
			if transport.TLSClientConfig != nil {
				dialer.TLSClientConfig = transport.TLSClientConfig.Clone()
			}
		}
	}
	return &Provider{config: cfg, wire: wire, endpoint: *endpoint, exec: dialer}, nil
}

func (*Provider) Name() string { return "sprites" }

func validRules(rules []NetworkRule) bool {
	if len(rules) > 64 {
		return false
	}
	for _, rule := range rules {
		if len(rule.Domain) > 253 || !hostName.MatchString(strings.TrimPrefix(rule.Domain, "*.")) || rule.Action != "allow" && rule.Action != "deny" {
			return false
		}
	}
	return true
}

func (p *Provider) name(project string) (string, error) {
	safe := strings.Trim(invalidSlug.ReplaceAllString(strings.ToLower(project), "-"), "-")
	if safe == "" || len(project) > 42 || strings.ContainsAny(project, "\r\n\x00") {
		return "", codesandbox.ErrInput
	}
	if name := p.config.NamePrefix + safe; safe == project && len(name) <= 63 {
		return name, nil
	}
	digest := sha256.Sum256([]byte(p.config.NamePrefix + "\x00" + project))
	return p.config.NamePrefix + hex.EncodeToString(digest[:10]), nil
}

func (p *Provider) ownedName(name string) bool {
	return slug.MatchString(name) && strings.HasPrefix(name, p.config.NamePrefix) && len(name) > len(p.config.NamePrefix)
}

func (p *Provider) send(ctx context.Context, method, where, mime string, query url.Values, body []byte) ([]byte, error) {
	fields := http.Header{"Authorization": {"Bearer " + p.config.Token}}
	if mime != "" {
		fields.Set("Content-Type", mime)
	}
	result, err := p.wire.Do(ctx, httpclient.Request{Method: method, URL: where, Query: query, Header: fields, Body: body})
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if result.Status == http.StatusNotFound {
			return nil, codesandbox.ErrNotFound
		}
		return nil, &vendorwire.Failure{Status: result.Status, Cause: codesandbox.ErrUpstream}
	}
	return result.Body, nil
}

func (p *Provider) request(ctx context.Context, method, location string, query url.Values, input, result any) error {
	var body []byte
	var mime string
	if input != nil {
		var err error
		body, err = json.Marshal(input)
		if err != nil || len(body) > 256<<10 {
			return codesandbox.ErrInput
		}
		mime = "application/json"
	}
	raw, err := p.send(ctx, method, location, mime, query, body)
	if err != nil {
		return err
	}
	if result != nil && json.Unmarshal(raw, result) != nil {
		return codesandbox.ErrOutput
	}
	return nil
}

func encode(prefix, value string) string {
	return prefix + base64.RawURLEncoding.EncodeToString([]byte(value))
}

func recordLabels(options codesandbox.Create) ([]string, error) {
	labels := []string{encode(projectTag, options.ProjectID)}
	if options.Lifetime > 0 {
		labels = append(labels, encode(expiryTag, time.Now().UTC().Add(options.Lifetime).Format(time.RFC3339Nano)))
	}
	for _, key := range slices.Sorted(maps.Keys(options.Labels)) {
		value := options.Labels[key]
		if key == "" || strings.Contains(key, "=") || len(key)+len(value) > 40 || strings.ContainsAny(key+value, "\x00\r\n") {
			return nil, codesandbox.ErrInput
		}
		labels = append(labels, encode(customTag, key+"="+value))
	}
	return labels, nil
}

func validEnvironment(input map[string]string) bool {
	if len(input) > 128 {
		return false
	}
	for key, value := range input {
		if !envKey.MatchString(key) || strings.ContainsRune(value, 0) || len(value) > 8192 {
			return false
		}
	}
	return true
}

func (p *Provider) Create(ctx context.Context, options codesandbox.Create) (codesandbox.Sandbox, error) {
	if err := options.ValidateStartup(); err != nil {
		return nil, err
	}
	if options.Command != nil || options.Template != "" || options.Ephemeral {
		return nil, codesandbox.ErrUnsupported
	}
	if options.Resources.CPUKind != "" || options.Resources.PIDsLimit != 0 {
		return nil, codesandbox.ErrUnsupported
	}
	name, err := p.name(options.ProjectID)
	if err != nil || !validEnvironment(options.Env) || len(options.Labels) > 20 || options.Lifetime < 0 || options.Lifetime > 30*24*time.Hour {
		return nil, codesandbox.ErrInput
	}
	labels, err := recordLabels(options)
	if err != nil {
		return nil, err
	}
	auth := "sprite"
	if p.config.PublicURL {
		auth = "public"
	}
	input := map[string]any{
		"name":              name,
		"environment":       options.Env,
		"url_settings":      map[string]string{"auth": auth},
		"labels":            labels,
		"wait_for_capacity": true,
	}
	if options.Resources != (codesandbox.ResourceLimits{}) {
		spriteCfg := make(map[string]any)
		if options.Resources.CPU > 0 {
			spriteCfg["cpus"] = int(math.Ceil(options.Resources.CPU))
		}
		if options.Resources.MemoryMB > 0 {
			spriteCfg["ram_mb"] = int(options.Resources.MemoryMB)
		}
		if options.Resources.DiskMB > 0 {
			spriteCfg["storage_gb"] = max(1, int(math.Ceil(float64(options.Resources.DiskMB)/1024)))
		}
		if len(spriteCfg) > 0 {
			input["config"] = spriteCfg
		}
	}
	var sprite fly.SpriteInfo
	err = p.request(ctx, http.MethodPost, "/v1/sprites", nil, input, &sprite)
	if err != nil {
		var conflict *vendorwire.Failure
		if !errors.As(err, &conflict) || conflict.Status != http.StatusConflict {
			return nil, err
		}
		existing, requested, err := p.entry(ctx, name)
		if err != nil || requested.ProjectID != options.ProjectID {
			return nil, codesandbox.ErrUpstream
		}
		if len(p.config.NetworkRules) != 0 {
			if err := existing.apply(ctx, p.config.NetworkRules); err != nil {
				return nil, err
			}
		}
		if p.config.ApplyPlatformEnv || len(p.config.ExtraViteAllowedHosts) > 0 {
			if err := existing.ApplyPlatformEnv(ctx, options.Env); err != nil {
				return nil, err
			}
		}
		return existing, nil
	}
	if sprite.Name != name {
		return nil, codesandbox.ErrOutput
	}
	result := &sandbox{provider: p, name: name, url: sprite.URL}
	if len(p.config.NetworkRules) != 0 {
		if err := result.apply(ctx, p.config.NetworkRules); err != nil {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			return nil, errors.Join(err, p.Destroy(cleanup, name))
		}
	}
	if p.config.ApplyPlatformEnv || len(p.config.ExtraViteAllowedHosts) > 0 {
		if err := result.ApplyPlatformEnv(ctx, options.Env); err != nil {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			return nil, errors.Join(err, p.Destroy(cleanup, name))
		}
	}
	return result, nil
}

func (p *Provider) descriptor(input fly.SpriteInfo) (codesandbox.Descriptor, bool) {
	if !p.ownedName(input.Name) {
		return codesandbox.Descriptor{}, false
	}
	row := codesandbox.Descriptor{ID: input.Name, Status: MapSpriteStatus(input.Status), CreatedAt: input.CreatedAt, Labels: make(map[string]string)}
	for _, label := range input.Labels {
		if len(label) > 128 {
			continue
		}
		var tag, encoded string
		for _, prefix := range []string{projectTag, expiryTag, customTag} {
			if suffix, ok := strings.CutPrefix(label, prefix); ok {
				tag, encoded = prefix, suffix
				break
			}
		}
		decoded, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
		if err != nil {
			continue
		}
		switch tag {
		case projectTag:
			if row.ProjectID != "" {
				return codesandbox.Descriptor{}, false
			}
			row.ProjectID = string(decoded)
		case expiryTag:
			row.EndsAt, _ = time.Parse(time.RFC3339Nano, string(decoded))
		case customTag:
			if key, value, valid := strings.Cut(string(decoded), "="); valid {
				row.Labels[key] = value
			}
		}
	}
	expected, err := p.name(row.ProjectID)
	return row, err == nil && expected == input.Name
}

func (p *Provider) entry(ctx context.Context, name string) (*sandbox, codesandbox.Descriptor, error) {
	if !p.ownedName(name) {
		return nil, codesandbox.Descriptor{}, codesandbox.ErrInput
	}
	var info fly.SpriteInfo
	if err := p.request(ctx, http.MethodGet, "/v1/sprites/"+name, nil, nil, &info); err != nil {
		return nil, codesandbox.Descriptor{}, err
	}
	project, ok := p.descriptor(info)
	if !ok || info.Name != name {
		return nil, codesandbox.Descriptor{}, codesandbox.ErrNotFound
	}
	return &sandbox{provider: p, name: name, url: info.URL}, project, nil
}

func (p *Provider) Get(ctx context.Context, name string) (codesandbox.Sandbox, error) {
	result, _, err := p.entry(ctx, name)
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (p *Provider) Describe(ctx context.Context, name string) (codesandbox.Descriptor, error) {
	_, result, err := p.entry(ctx, name)
	return result, err
}

func (p *Provider) Destroy(ctx context.Context, name string) error {
	_, _, err := p.entry(ctx, name)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	err = p.request(ctx, http.MethodDelete, "/v1/sprites/"+name, nil, nil, nil)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	return err
}

func (p *Provider) List(ctx context.Context, query codesandbox.Query) ([]codesandbox.Descriptor, error) {
	if err := query.Validate(); err != nil {
		return nil, err
	}
	results := make([]codesandbox.Descriptor, 0)
	if query.ProjectID != "" {
		name, err := p.name(query.ProjectID)
		if err != nil {
			return nil, err
		}
		row, err := p.Describe(ctx, name)
		if errors.Is(err, codesandbox.ErrNotFound) {
			return results, nil
		}
		if err != nil {
			return nil, err
		}
		if query.Matches(row) {
			results = append(results, row)
		}
		return results, nil
	}
	filter := url.Values{"prefix": {p.config.NamePrefix}, "max_results": {"100"}}
	seen := make(map[string]bool)
	for range 50 {
		var page fly.SpriteList
		if err := p.request(ctx, http.MethodGet, "/v1/sprites", filter, nil, &page); err != nil {
			return nil, err
		}
		for _, info := range page.Sprites {
			if row, ok := p.descriptor(info); ok && query.Matches(row) {
				results = append(results, row)
			}
		}
		if !page.HasMore {
			return results, nil
		}
		token := page.NextContinuationToken
		if token == "" || seen[token] || len(token) > 4096 {
			return nil, codesandbox.ErrOutput
		}
		seen[token] = true
		filter.Set("continuation_token", token)
	}
	return nil, codesandbox.ErrOutput
}

// Close is safe to call after use. Each execution closes its own connection.
func (*Provider) Close() error { return nil }
