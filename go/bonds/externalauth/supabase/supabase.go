// Package supabase verifies user access tokens against a Supabase Auth project.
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
	URL         string
	AnonKey     string
	ServiceRole string
	Timeout     time.Duration
	HTTPClient  httpclient.Client
}

func (Config) String() string   { return "Supabase external authentication configuration" }
func (Config) GoString() string { return "Supabase external authentication configuration" }

type Provider struct {
	transport      vendorwire.Transport
	anonKey        string
	hasServiceRole bool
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
	if config.HTTPClient == nil {
		client, err := nethttp.New(nethttp.Config{BaseURL: config.URL, Timeout: config.Timeout, MaxResponseBytes: 64 << 10})
		if err != nil {
			return nil, errors.New("supabase: invalid authentication endpoint or timeout")
		}
		config.HTTPClient = client
	}
	transport, err := vendorwire.New(config.URL, config.Timeout, config.HTTPClient)
	if err != nil {
		return nil, err
	}
	return &Provider{transport: transport, anonKey: config.AnonKey, hasServiceRole: config.ServiceRole != ""}, nil
}

func FromEnv() (*Provider, error) {
	return New(Config{URL: firstEnv("SUPABASE_URL", "VITE_SUPABASE_URL"),
		AnonKey:     firstEnv("SUPABASE_ANON_KEY", "VITE_SUPABASE_ANON_KEY", "VITE_SUPABASE_PUBLISHABLE_KEY"),
		ServiceRole: os.Getenv("SUPABASE_SERVICE_ROLE_KEY")})
}

func firstEnv(names ...string) string {
	for _, name := range names {
		if value := os.Getenv(name); value != "" {
			return value
		}
	}
	return ""
}

func (p *Provider) HasServiceRole() bool { return p.hasServiceRole }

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
	if !validCredential(token) {
		return nil, nil
	}
	type authUser struct {
		ID    string  `json:"id"`
		Email *string `json:"email"`
	}
	unverified := errors.New("supabase: identity could not be verified")
	user, _, err := vendorwire.Read[authUser](ctx, p.transport, "/auth/v1/user", nil, http.Header{
		"Authorization": {"Bearer " + token},
		"Apikey":        {p.anonKey},
	}, unverified, unverified)
	if err != nil {
		return nil, ctx.Err()
	}
	if user.ID == "" || user.ID != strings.TrimSpace(user.ID) || strings.ContainsAny(user.ID, "\r\n") {
		return nil, nil
	}
	return &externalauth.User{UserID: user.ID, Email: user.Email}, nil
}
