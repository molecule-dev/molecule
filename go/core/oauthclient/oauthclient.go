// Package oauthclient defines outbound OAuth 2.0 token workflows.
package oauthclient

import (
	"context"
	"errors"
	"net/http"
	"net/url"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "oauth-client"

var ErrUnbonded = errors.New("OAuth client provider is not configured")

type GrantType string

const (
	AuthorizationCode GrantType = "authorization_code"
	ClientCredentials GrantType = "client_credentials"
	RefreshGrant      GrantType = "refresh_token"
)

type ResponseType string

const (
	CodeResponse  ResponseType = "code"
	TokenResponse ResponseType = "token"
)

type Config struct {
	ID               string
	ClientID         string
	ClientSecret     string
	AuthorizationURL string
	TokenURL         string
	RevocationURL    string
	RedirectURI      string
	Scopes           []string
	ScopeDelimiter   string
}

func (Config) String() string   { return "OAuth client configuration" }
func (Config) GoString() string { return "OAuth client configuration" }

type Tokens struct {
	ProviderAccountID string   `json:"-"`
	AccessToken       string   `json:"accessToken"`
	RefreshToken      string   `json:"refreshToken,omitempty"`
	TokenType         string   `json:"tokenType"`
	ExpiresIn         *float64 `json:"expiresIn,omitempty"`
	ExpiresAt         string   `json:"expiresAt,omitempty"`
	Scope             string   `json:"scope,omitempty"`
}

func (Tokens) String() string   { return "OAuth tokens" }
func (Tokens) GoString() string { return "OAuth tokens" }

type AuthorizationOptions struct {
	State               string
	CodeChallenge       string
	CodeChallengeMethod string
	AdditionalParams    url.Values
}

type ExchangeOptions struct {
	CodeVerifier     string
	AdditionalParams url.Values
}

type RequestOptions struct {
	Method      string
	Headers     http.Header
	Body        any
	ContentType string
}

type Provider interface {
	GetAuthorizationURL(Config, AuthorizationOptions) (*url.URL, error)
	GetToken(context.Context, Config, string, ExchangeOptions) (Tokens, error)
	RefreshToken(context.Context, Config, string) (Tokens, error)
	Request(context.Context, Tokens, string, RequestOptions) (any, error)
	RevokeToken(context.Context, Config, string) error
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func GetAuthorizationURL(registry *bond.Registry, config Config, opts AuthorizationOptions) (*url.URL, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetAuthorizationURL(config, opts)
}

func GetToken(ctx context.Context, registry *bond.Registry, config Config, code string, opts ExchangeOptions) (Tokens, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Tokens{}, err
	}
	return provider.GetToken(ctx, config, code, opts)
}

func RefreshToken(ctx context.Context, registry *bond.Registry, config Config, refreshToken string) (Tokens, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Tokens{}, err
	}
	return provider.RefreshToken(ctx, config, refreshToken)
}

func Request(ctx context.Context, registry *bond.Registry, tokens Tokens, target string, opts RequestOptions) (any, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Request(ctx, tokens, target, opts)
}

func RevokeToken(ctx context.Context, registry *bond.Registry, config Config, token string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.RevokeToken(ctx, config, token)
}
