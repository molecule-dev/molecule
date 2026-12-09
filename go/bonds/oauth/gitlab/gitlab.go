// Package gitlab implements GitLab OAuth PKCE and verified user profiles.
package gitlab

import (
	"cmp"
	"context"
	"encoding/json"
	"net/url"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const Name = "gitlab"

type Config struct {
	ClientID     string
	ClientSecret string `json:"-"`
	// A different endpoint or custom client requires explicit application credentials.
	AuthorizeURL, TokenURL, ProfileURL string
	RedirectURI                        string
	Client                             httpclient.Client `json:"-"`
}

type Provider struct {
	wire       oauthwire.Client
	missingKey string
}

var _ oauth.Provider = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	authorizeURL := oauthwire.EnvOr("", "OAUTH_GITLAB_AUTHORIZE_URL", "https://gitlab.com/oauth/authorize")
	tokenURL := oauthwire.EnvOr("", "OAUTH_GITLAB_TOKEN_URL", "https://gitlab.com/oauth/token")
	profileURL := oauthwire.EnvOr("", "OAUTH_GITLAB_USER_URL", "https://gitlab.com/api/v4/user")
	wireConfig := oauthwire.Config{
		ClientID: cfg.ClientID, ClientSecret: cfg.ClientSecret,
		AuthorizeURL:       cmp.Or(cfg.AuthorizeURL, authorizeURL),
		TokenURL:           cmp.Or(cfg.TokenURL, tokenURL),
		ProfileURL:         cmp.Or(cfg.ProfileURL, profileURL),
		DefaultRedirectURI: oauthwire.EnvOr(cfg.RedirectURI, "APP_ORIGIN", ""),
		Scopes:             "read_user", Client: cfg.Client,
	}
	if cfg.Client == nil && wireConfig.AuthorizeURL == authorizeURL && wireConfig.TokenURL == tokenURL && wireConfig.ProfileURL == profileURL {
		wireConfig.ClientID = oauthwire.EnvOr(cfg.ClientID, clientIDKey, "")
		wireConfig.ClientSecret = oauthwire.EnvOr(cfg.ClientSecret, clientSecretKey, "")
	}
	missing := ""
	if wireConfig.ClientID == "" {
		missing = clientIDKey
	} else if wireConfig.ClientSecret == "" {
		missing = clientSecretKey
	}
	wire, err := oauthwire.New(wireConfig)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, missingKey: missing}, nil
}

func (Config) String() string        { return "GitLab OAuth configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "GitLab OAuth provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) Authorize(params oauth.Authorization) (*url.URL, error) {
	if p.missingKey != "" {
		return nil, oauthwire.NotConfigured(p.missingKey, "GitLab OAuth", SecretDefinitions())
	}
	return p.wire.Authorize(params)
}

func (p *Provider) Verify(ctx context.Context, exchange oauth.Exchange) (oauth.User, error) {
	if p.missingKey != "" {
		return oauth.User{}, oauthwire.NotConfigured(p.missingKey, "GitLab OAuth", SecretDefinitions())
	}
	token, err := p.wire.AccessToken(ctx, exchange)
	if err != nil {
		return oauth.User{}, err
	}
	type profile struct {
		ID                         json.RawMessage
		Username, Name, Bio, Email string
		Avatar                     string `json:"avatar_url"`
		ConfirmedAt                string `json:"confirmed_at"`
	}
	data, err := oauthwire.Profile[profile](ctx, p.wire, "", token)
	if err != nil {
		return oauth.User{}, err
	}
	subject := oauthwire.Subject(data.ID)
	if subject == "" {
		return oauth.User{}, oauth.ErrRejected
	}
	handle := strings.TrimSpace(data.Username)
	if handle == "" {
		handle = subject
	}
	_, confirmed := time.Parse(time.RFC3339Nano, data.ConfirmedAt)
	return oauth.User{Subject: subject, Username: handle + "@" + Name, Name: data.Name, Bio: data.Bio, Avatar: data.Avatar,
		Email: data.Email, EmailVerified: data.Email != "" && confirmed == nil}, nil
}
