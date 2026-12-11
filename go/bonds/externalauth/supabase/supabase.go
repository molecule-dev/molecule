// Package supabase verifies access tokens and provides project-scoped server clients.
package supabase

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/externalauth"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const defaultTimeout = 8 * time.Second

var authValue = regexp.MustCompile(`^[A-Za-z0-9._~+/=-]+$`)

type Config struct {
	URL         string `json:"-"`
	AnonKey     string `json:"-"`
	ServiceRole string `json:"-"`
	Timeout     time.Duration
	HTTPClient  httpclient.Client `json:"-"`
}

func (Config) String() string   { return "Supabase external authentication configuration" }
func (Config) GoString() string { return "Supabase external authentication configuration" }

type Provider struct {
	verification vendorwire.Transport
	anonymous    *Client
	service      *Client
}

var _ externalauth.Provider = (*Provider)(nil)

func (Provider) String() string   { return "Supabase external authentication provider" }
func (Provider) GoString() string { return "Supabase external authentication provider" }

func New(config Config) (*Provider, error) {
	if !validCredential(config.AnonKey) || serviceCredential(config.AnonKey) {
		return nil, errors.New("supabase: a project public key is required")
	}
	if config.ServiceRole != "" && (!validCredential(config.ServiceRole) || config.ServiceRole == config.AnonKey) {
		return nil, errors.New("supabase: invalid separate service-role configuration")
	}
	if config.Timeout == 0 {
		config.Timeout = defaultTimeout
	}
	verificationClient := config.HTTPClient
	if verificationClient == nil {
		client, err := nethttp.New(nethttp.Config{BaseURL: config.URL, Timeout: config.Timeout, MaxResponseBytes: 64 << 10, RejectRedirects: true})
		if err != nil {
			return nil, errors.New("supabase: invalid authentication endpoint or timeout")
		}
		verificationClient = client
	}
	verification, err := vendorwire.NewWithoutRedirects(config.URL, config.Timeout, verificationClient)
	if err != nil {
		return nil, err
	}
	transport, err := vendorwire.NewWithoutRedirects(config.URL, config.Timeout, config.HTTPClient)
	if err != nil {
		return nil, err
	}
	provider := &Provider{verification: verification, anonymous: &Client{transport: transport, key: config.AnonKey}}
	if config.ServiceRole != "" {
		provider.service = &Client{transport: transport, key: config.ServiceRole, privileged: true}
	}
	return provider, nil
}

func FromEnv() (*Provider, error) {
	config := Config{URL: firstEnv("SUPABASE_URL", "VITE_SUPABASE_URL"),
		AnonKey:     firstEnv("SUPABASE_ANON_KEY", "VITE_SUPABASE_ANON_KEY", "VITE_SUPABASE_PUBLISHABLE_KEY"),
		ServiceRole: os.Getenv("SUPABASE_SERVICE_ROLE_KEY")}
	var missing []string
	if config.URL == "" {
		missing = append(missing, "SUPABASE_URL (or VITE_SUPABASE_URL)")
	}
	if config.AnonKey == "" {
		missing = append(missing, "SUPABASE_ANON_KEY (or VITE_SUPABASE_ANON_KEY / VITE_SUPABASE_PUBLISHABLE_KEY)")
	}
	if len(missing) != 0 {
		return nil, errors.New("supabase: missing " + strings.Join(missing, " and "))
	}
	return New(config)
}

func firstEnv(names ...string) string {
	for _, name := range names {
		if value := os.Getenv(name); value != "" {
			return value
		}
	}
	return ""
}

func (p *Provider) HasServiceRole() bool { return p.service != nil }

// AnonClient returns a client constrained by the project's Row Level Security.
func (p *Provider) AnonClient() *Client { return p.anonymous }

// ServiceClient returns a privileged client only when separately configured.
func (p *Provider) ServiceClient() (*Client, error) {
	if !p.HasServiceRole() {
		return nil, ErrServiceRoleUnavailable
	}
	return p.service, nil
}

func validCredential(token string) bool {
	return len(token) <= 16384 && authValue.MatchString(token)
}

func serviceCredential(key string) bool {
	if strings.HasPrefix(key, "sb_secret_") {
		return true
	}
	parts := strings.Split(key, ".")
	if len(parts) != 3 {
		return false
	}
	// The legacy key's unverified payload only prevents accidentally wiring
	// a privileged key. It is never used to authenticate a user.
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return false
	}
	var claims struct {
		Role string `json:"role"`
	}
	return json.Unmarshal(payload, &claims) == nil && claims.Role == "service_role"
}

func (p *Provider) VerifyUserToken(ctx context.Context, token string) (*externalauth.User, error) {
	if !validCredential(token) || serviceCredential(token) {
		return nil, nil
	}
	unverified := errors.New("supabase: identity could not be verified")
	raw, _, err := vendorwire.Read[json.RawMessage](ctx, p.verification, "/auth/v1/user", nil, http.Header{
		"Authorization": {"Bearer " + token},
		"Apikey":        {p.anonymous.key},
	}, unverified, unverified)
	if err != nil {
		return nil, ctx.Err()
	}
	var envelope struct {
		User json.RawMessage `json:"user"`
	}
	if json.Unmarshal(raw, &envelope) != nil {
		return nil, nil
	}
	if len(envelope.User) != 0 && string(envelope.User) != "null" {
		raw = envelope.User
	}
	var user struct {
		ID    string          `json:"id"`
		Email json.RawMessage `json:"email"`
	}
	if json.Unmarshal(raw, &user) != nil || user.ID == "" || user.ID != strings.TrimSpace(user.ID) || strings.ContainsAny(user.ID, "\r\n") {
		return nil, nil
	}
	var email *string
	if len(user.Email) > 0 && json.Unmarshal(user.Email, &email) != nil {
		email = nil
	}
	return &externalauth.User{UserID: user.ID, Email: email}, nil
}
