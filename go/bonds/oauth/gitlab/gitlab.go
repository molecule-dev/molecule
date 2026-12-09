// Package gitlab implements GitLab OAuth PKCE and verified user profiles.
package gitlab

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const Name = "gitlab"

type Config struct {
	ClientID                           string
	ClientSecret                       string `json:"-"`
	AuthorizeURL, TokenURL, ProfileURL string
	RedirectURI                        string
	Client                             httpclient.Client `json:"-"`
}

type Provider struct {
	wire        oauthwire.Client
	redirectURI string
	missingKey  string
}

var _ oauth.Provider = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	id := oauthwire.EnvOr(cfg.ClientID, clientIDKey, "")
	secret := oauthwire.EnvOr(cfg.ClientSecret, clientSecretKey, "")
	missing := ""
	if id == "" {
		missing = clientIDKey
	} else if secret == "" {
		missing = clientSecretKey
	}
	wire, err := oauthwire.New(oauthwire.Config{
		ClientID: id, ClientSecret: secret,
		AuthorizeURL: oauthwire.EnvOr(cfg.AuthorizeURL, "OAUTH_GITLAB_AUTHORIZE_URL", "https://gitlab.com/oauth/authorize"),
		TokenURL:     oauthwire.EnvOr(cfg.TokenURL, "OAUTH_GITLAB_TOKEN_URL", "https://gitlab.com/oauth/token"),
		ProfileURL:   oauthwire.EnvOr(cfg.ProfileURL, "OAUTH_GITLAB_USER_URL", "https://gitlab.com/api/v4/user"),
		Scopes:       "read_user", Client: cfg.Client,
	})
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, redirectURI: oauthwire.EnvOr(cfg.RedirectURI, "APP_ORIGIN", ""), missingKey: missing}, nil
}

func (Config) String() string        { return "GitLab OAuth configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "GitLab OAuth provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) configurationError() error {
	service := secrets.New(nil)
	_ = service.Register(SecretDefinitions()...)
	return errors.Join(oauthwire.ErrConfiguration, service.NotConfigured(p.missingKey, "GitLab OAuth"))
}

func (p *Provider) Authorize(params oauth.Authorization) (*url.URL, error) {
	if p.missingKey != "" {
		return nil, p.configurationError()
	}
	return p.wire.Authorize(params)
}

func (p *Provider) Verify(ctx context.Context, exchange oauth.Exchange) (oauth.User, error) {
	if p.missingKey != "" {
		return oauth.User{}, p.configurationError()
	}
	if exchange.RedirectURI == "" {
		exchange.RedirectURI = p.redirectURI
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
	subject := parseSubject(data.ID)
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

func parseSubject(raw json.RawMessage) string {
	var subject string
	if json.Unmarshal(raw, &subject) == nil {
		return strings.TrimSpace(subject)
	}
	number, err := strconv.ParseUint(string(raw), 10, 53)
	if err != nil || number == 0 {
		return ""
	}
	return strconv.FormatUint(number, 10)
}
