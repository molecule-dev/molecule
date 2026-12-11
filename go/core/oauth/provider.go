package oauth

import (
	"context"
	"errors"
	"net"
	"net/url"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var ErrProvider = errors.New("oauth: invalid provider configuration")

var providerName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)

type VerifyFunc func(context.Context, Exchange) (User, error)

func (verify VerifyFunc) Verify(ctx context.Context, exchange Exchange) (User, error) {
	return verify(ctx, exchange)
}

type AuthorizeFunc func(Authorization) (*url.URL, error)

// ProviderConfig builds a named OAuth bond from its exchange and optional
// browser authorization callbacks.
type ProviderConfig struct {
	ServerName      string
	Verify          VerifyFunc
	GetAuthorizeURL AuthorizeFunc
}

type ConfiguredProvider struct{ config ProviderConfig }

func NewProvider(config ProviderConfig) (*ConfiguredProvider, error) {
	if !providerName.MatchString(config.ServerName) || config.Verify == nil {
		return nil, ErrProvider
	}
	return &ConfiguredProvider{config: config}, nil
}

func (p *ConfiguredProvider) Name() string { return p.config.ServerName }

func (p *ConfiguredProvider) Authorize(params Authorization) (*url.URL, error) {
	if p.config.GetAuthorizeURL == nil {
		return nil, ErrAuthorizationNotConfigured
	}
	if params.Challenge != "" && params.ChallengeMethod == "" {
		params.ChallengeMethod = S256
	}
	if params.State == "" || params.ChallengeMethod != "" && params.ChallengeMethod != S256 && params.ChallengeMethod != Plain {
		return nil, ErrProvider
	}
	address, err := p.config.GetAuthorizeURL(params)
	if err == nil && (address == nil || address.String() == "") {
		return nil, ErrAuthorizationUnavailable
	}
	if err == nil && !TrustedURL(address) {
		return nil, ErrProvider
	}
	return address, err
}

func (p *ConfiguredProvider) Verify(ctx context.Context, exchange Exchange) (User, error) {
	if exchange.Code == "" {
		return User{}, ErrRejected
	}
	user, err := p.config.Verify(ctx, exchange)
	if err != nil {
		return User{}, err
	}
	if user.Subject == "" {
		return User{}, ErrRejected
	}
	if user.OAuthServer == "" {
		user.OAuthServer = p.config.ServerName
	}
	return user, nil
}

func RegisterProvider(registry *bond.Registry, name string, verifier Verifier) error {
	return bond.RegisterNamed(registry, Category, name, verifier)
}

func SetProvider(registry *bond.Registry, name string, verifier Verifier) error {
	return bond.ReplaceNamed(registry, Category, name, verifier)
}

func GetVerifier(registry *bond.Registry, name string) (Verifier, bool) {
	return bond.GetNamed[Verifier](registry, Category, name)
}

func GetAuthorizer(registry *bond.Registry, name string) (Authorizer, bool) {
	return bond.GetNamed[Authorizer](registry, Category, name)
}

// TrustedURL accepts HTTPS or loopback HTTP without embedded credentials.
func TrustedURL(value *url.URL) bool {
	if value == nil || value.User != nil || value.Hostname() == "" || value.Opaque != "" ||
		strings.ContainsAny(value.Host, "\\\r\n\t") {
		return false
	}
	host := value.Hostname()
	ip := net.ParseIP(host)
	return value.Scheme == "https" || value.Scheme == "http" && (strings.EqualFold(host, "localhost") || ip != nil && ip.IsLoopback())
}
