// Package paypal implements PayPal's billing and checkout REST operations.
package paypal

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultBaseURL = "https://api-m.sandbox.paypal.com"
	DefaultTimeout = 30 * time.Second
	clientIDEnv    = "PAYPAL_CLIENT_ID"
	secretEnv      = "PAYPAL_CLIENT_SECRET"
	baseEnv        = "PAYPAL_BASE_URL"
	webhookEnv     = "PAYPAL_WEBHOOK_ID"
)

var (
	ErrInput    = errors.New("PayPal: invalid request")
	ErrResponse = errors.New("PayPal: invalid response")
	genericID   = regexp.MustCompile(`^[A-Za-z0-9_-]{1,108}$`)
)

type Config struct {
	ClientID, ClientSecret, BaseURL, WebhookID string
	Timeout                                    time.Duration
	Client                                     httpclient.Client
	Now                                        func() time.Time
}

func (Config) String() string     { return "PayPal configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	config  Config
	mu      sync.Mutex
	cache   token
	refresh singleflight.Group
}

type token struct {
	scope [32]byte
	value string
	until time.Time
}

func New(config Config) *Provider {
	if config.Now == nil {
		config.Now = time.Now
	}
	return &Provider{config: config}
}

func (*Provider) String() string     { return "PayPal payment provider" }
func (p *Provider) GoString() string { return p.String() }

// SecretDefinitions returns the PayPal REST configuration declarations for an application registry.
func SecretDefinitions() []secrets.Definition {
	required := true
	optional := false
	const help = "https://developer.paypal.com/dashboard/applications/sandbox"
	return []secrets.Definition{
		{Key: clientIDEnv, Description: "PayPal REST application client ID", HelpURL: help, Required: &required, Example: "AXx..."},
		{Key: secretEnv, Description: "PayPal REST application secret", HelpURL: help, Required: &required, Example: "ELx..."},
		{Key: baseEnv, Description: "PayPal API base URL", Required: &optional, Example: DefaultBaseURL},
		{Key: webhookEnv, Description: "PayPal webhook ID", HelpURL: help, Required: &optional, Example: "5WH..."},
	}
}

func RegisterSecrets(service *secrets.Service) error {
	return service.Register(SecretDefinitions()...)
}

// BaseURL returns the configured PayPal API base URL with trailing slashes removed.
func (p *Provider) BaseURL() string {
	base := p.config.BaseURL
	if base == "" {
		base = os.Getenv(baseEnv)
	}
	if base == "" {
		base = DefaultBaseURL
	}
	return strings.TrimRight(strings.TrimSpace(base), "/")
}

type APIError struct {
	Status  int
	Name    string
	DebugID string
}

func (e *APIError) Error() string { return fmt.Sprintf("PayPal: request failed (HTTP %d)", e.Status) }

func notConfigured(key, capability string) error {
	return errors.Join(payments.ErrProviderConfig, secrets.New(nil).NotConfigured(key, capability))
}

type remote struct {
	config Config
	wire   vendorwire.Transport
	scope  [32]byte
}

func (p *Provider) connect() (remote, error) {
	cfg := p.config
	if cfg.ClientID == "" {
		cfg.ClientID = os.Getenv(clientIDEnv)
	}
	if cfg.ClientSecret == "" {
		cfg.ClientSecret = os.Getenv(secretEnv)
	}
	if cfg.ClientID == "" {
		return remote{}, notConfigured(clientIDEnv, "PayPal payments")
	}
	if cfg.ClientSecret == "" {
		return remote{}, notConfigured(secretEnv, "PayPal payments")
	}
	if strings.ContainsAny(cfg.ClientID, ":\r\n\x00") || strings.ContainsAny(cfg.ClientSecret, "\r\n\x00") ||
		len(cfg.ClientID) > 8192 || len(cfg.ClientSecret) > 8192 {
		return remote{}, payments.ErrProviderConfig
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv(baseEnv)
		if cfg.BaseURL == "" {
			cfg.BaseURL = DefaultBaseURL
		}
	}
	if cfg.WebhookID == "" {
		cfg.WebhookID = os.Getenv(webhookEnv)
	}
	cfg.BaseURL = strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if cfg.Timeout == 0 {
		cfg.Timeout = DefaultTimeout
	}
	if cfg.Client == nil {
		var err error
		cfg.Client, err = nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: cfg.Timeout, MaxResponseBytes: 2 << 20, RejectRedirects: true})
		if err != nil {
			return remote{}, payments.ErrProviderConfig
		}
	}
	wire, err := vendorwire.New(cfg.BaseURL, cfg.Timeout, cfg.Client)
	if err != nil {
		return remote{}, payments.ErrProviderConfig
	}
	return remote{config: cfg, wire: wire, scope: sha256.Sum256([]byte(cfg.BaseURL + "\x00" + cfg.ClientID + "\x00" + cfg.ClientSecret))}, nil
}

func (p *Provider) cached(scope [32]byte) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cache.scope == scope && p.config.Now().Before(p.cache.until) {
		return p.cache.value
	}
	return ""
}

func (p *Provider) forget(scope [32]byte, bearer string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cache.scope == scope && p.cache.value == bearer {
		p.cache = token{}
	}
}

func (p *Provider) AccessToken(ctx context.Context) (string, error) {
	session, err := p.connect()
	if err != nil {
		return "", err
	}
	return p.accessToken(ctx, session)
}

func (p *Provider) accessToken(ctx context.Context, session remote) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if value := p.cached(session.scope); value != "" {
		return value, nil
	}
	refresh := p.refresh.DoChan(string(session.scope[:]), func() (any, error) {
		if value := p.cached(session.scope); value != "" {
			return value, nil
		}
		return p.fetchToken(ctx, session)
	})
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case result := <-refresh:
		if result.Err != nil {
			return "", result.Err
		}
		return result.Val.(string), nil
	}
}

func (p *Provider) fetchToken(ctx context.Context, session remote) (string, error) {
	basic := base64.StdEncoding.EncodeToString([]byte(session.config.ClientID + ":" + session.config.ClientSecret))
	start := p.config.Now()
	response, err := session.wire.Do(ctx, httpclient.Request{
		Method: http.MethodPost, URL: "/v1/oauth2/token",
		Header: http.Header{"Authorization": {"Basic " + basic}, "Content-Type": {"application/x-www-form-urlencoded"}},
		Body:   "grant_type=client_credentials",
	})
	if err != nil {
		return "", requestError(ctx, session, response, "")
	}
	var payload struct {
		Token     string `json:"access_token"`
		TokenType string `json:"token_type"`
		Expires   int64  `json:"expires_in"`
	}
	if json.Unmarshal(response.Body, &payload) != nil || payload.Token == "" || len(payload.Token) > 16384 ||
		strings.ContainsAny(payload.Token, " \r\n\t\x00") || payload.TokenType != "" && !strings.EqualFold(payload.TokenType, "Bearer") ||
		payload.Expires < 0 {
		return "", ErrResponse
	}
	ttl := 5 * time.Minute
	if payload.Expires != 0 {
		ttl = time.Duration(min(payload.Expires, 86400)) * time.Second
	}
	p.mu.Lock()
	p.cache = token{scope: session.scope, value: payload.Token, until: start.Add(ttl - min(ttl/4, time.Minute))}
	p.mu.Unlock()
	return payload.Token, nil
}

func requestError(ctx context.Context, session remote, response httpclient.Response, bearer string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	var failure struct {
		Name    string `json:"name"`
		OAuth   string `json:"error"`
		DebugID string `json:"debug_id"`
	}
	_ = json.Unmarshal(response.Body, &failure)
	if failure.Name == "" {
		failure.Name = failure.OAuth
	}
	safe := func(value string) string {
		if !genericID.MatchString(value) || strings.Contains(value, session.config.ClientSecret) ||
			strings.Contains(value, session.config.ClientID) || bearer != "" && strings.Contains(value, bearer) {
			return ""
		}
		return value
	}
	return &APIError{Status: response.Status, Name: safe(failure.Name), DebugID: safe(failure.DebugID)}
}

func call[T any](ctx context.Context, p *Provider, session remote, method, path, idempotency string, input any) (T, error) {
	var result T
	if idempotency != "" && !genericID.MatchString(idempotency) {
		return result, ErrInput
	}
	bearer, err := p.accessToken(ctx, session)
	if err != nil {
		return result, err
	}
	headers := http.Header{"Authorization": {"Bearer " + bearer}, "Accept": {"application/json"}}
	if input != nil {
		headers.Set("Content-Type", "application/json")
	}
	if idempotency != "" {
		// PayPal accepts request IDs of at most 38 bytes.
		if len(idempotency) > 38 {
			sum := sha256.Sum256([]byte(idempotency))
			idempotency = "go-" + hex.EncodeToString(sum[:16])
		}
		headers.Set("PayPal-Request-Id", idempotency)
	}
	if method == http.MethodPost && strings.HasPrefix(path, ordersPath) {
		headers.Set("Prefer", "return=representation")
	}
	response, err := session.wire.Do(ctx, httpclient.Request{Method: method, URL: path, Header: headers, Body: input})
	if err != nil {
		if response.Status == http.StatusUnauthorized {
			p.forget(session.scope, bearer)
		}
		return result, requestError(ctx, session, response, bearer)
	}
	if response.Status == http.StatusNoContent {
		return result, nil
	}
	if json.Unmarshal(response.Body, &result) != nil {
		return result, ErrResponse
	}
	return result, nil
}

func validID(value, prefix string) bool {
	return genericID.MatchString(value) && strings.HasPrefix(value, prefix) && len(value) > len(prefix)
}
