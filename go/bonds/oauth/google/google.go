// Package google implements Google OAuth authorization and OpenID user information.
package google

import (
	"context"
	"net/url"
	"strings"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

type Config struct {
	ClientID                           string
	ClientSecret                       string `json:"-"`
	AuthorizeURL, TokenURL, ProfileURL string
	RedirectURI                        string
	Client                             httpclient.Client `json:"-"`
}

type Provider struct{ wire oauthwire.Client }

var _ oauth.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	wire, err := oauthwire.New(oauthwire.Config{
		ClientID: oauthwire.EnvOr(config.ClientID, "OAUTH_GOOGLE_CLIENT_ID", ""), ClientSecret: oauthwire.EnvOr(config.ClientSecret, "OAUTH_GOOGLE_CLIENT_SECRET", ""),
		AuthorizeURL:       oauthwire.EnvOr(config.AuthorizeURL, "OAUTH_GOOGLE_AUTHORIZE_URL", "https://accounts.google.com/o/oauth2/v2/auth"),
		TokenURL:           oauthwire.EnvOr(config.TokenURL, "OAUTH_GOOGLE_TOKEN_URL", "https://www.googleapis.com/oauth2/v4/token"),
		ProfileURL:         oauthwire.EnvOr(config.ProfileURL, "OAUTH_GOOGLE_USER_URL", "https://www.googleapis.com/oauth2/v3/userinfo"),
		DefaultRedirectURI: oauthwire.EnvOr(config.RedirectURI, "APP_ORIGIN", ""),
		Scopes:             "openid email profile", Client: config.Client,
	})
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire}, nil
}

func (Config) String() string        { return "Google OAuth configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "Google OAuth provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) Authorize(params oauth.Authorization) (*url.URL, error) {
	return p.wire.Authorize(params)
}

func (p *Provider) Verify(ctx context.Context, exchange oauth.Exchange) (oauth.User, error) {
	token, err := p.wire.AccessToken(ctx, exchange)
	if err != nil {
		return oauth.User{}, err
	}
	type profile struct {
		Sub, Name, Email, Picture string
		EmailVerified             bool `json:"email_verified"`
		VerifiedEmail             bool `json:"verified_email"`
	}
	data, err := oauthwire.Profile[profile](ctx, p.wire, "", token)
	if err != nil {
		return oauth.User{}, err
	}
	if data.Sub == "" {
		return oauth.User{}, oauth.ErrRejected
	}
	handle, _, _ := strings.Cut(data.Email, "@")
	if handle == "" {
		handle = data.Sub
	}
	return oauth.User{Subject: data.Sub, Username: handle + "@google", Name: data.Name, Avatar: data.Picture, Email: data.Email,
		EmailVerified: data.Email != "" && (data.EmailVerified || data.VerifiedEmail)}, nil
}
