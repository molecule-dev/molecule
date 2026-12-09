// Package github implements GitHub OAuth and verified mailbox discovery.
package github

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strings"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const Name = "github"

type Config struct {
	ClientID                                     string
	ClientSecret                                 string `json:"-"`
	AuthorizeURL, TokenURL, ProfileURL, EmailURL string
	RedirectURI                                  string
	Client                                       httpclient.Client `json:"-"`
}

type Provider struct {
	wire        oauthwire.Client
	emails      string
	redirectURI string
	missingKey  string
}

var _ oauth.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	profileURL := oauthwire.EnvOr(config.ProfileURL, "OAUTH_GITHUB_USER_URL", "https://api.github.com/user")
	profile, err := url.Parse(profileURL)
	if err != nil {
		return nil, errors.New("github OAuth: invalid profile endpoint")
	}
	profile.RawPath = strings.TrimRight(profile.EscapedPath(), "/") + "/emails"
	profile.Path = strings.TrimRight(profile.Path, "/") + "/emails"
	emails := oauthwire.EnvOr(config.EmailURL, "OAUTH_GITHUB_EMAILS_URL", profile.String())
	if !oauthwire.ValidEndpoint(emails) {
		return nil, errors.New("github OAuth: invalid email endpoint")
	}
	id := oauthwire.EnvOr(config.ClientID, clientIDKey, "")
	secret := oauthwire.EnvOr(config.ClientSecret, clientSecretKey, "")
	missing := ""
	if id == "" {
		missing = clientIDKey
	} else if secret == "" {
		missing = clientSecretKey
	}
	wire, err := oauthwire.New(oauthwire.Config{
		ClientID: id, ClientSecret: secret,
		AuthorizeURL: oauthwire.EnvOr(config.AuthorizeURL, "OAUTH_GITHUB_AUTHORIZE_URL", "https://github.com/login/oauth/authorize"),
		TokenURL:     oauthwire.EnvOr(config.TokenURL, "OAUTH_GITHUB_TOKEN_URL", "https://github.com/login/oauth/access_token"),
		ProfileURL:   profileURL,
		Scopes:       "read:user user:email", Client: config.Client,
	})
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, emails: emails, redirectURI: oauthwire.EnvOr(config.RedirectURI, "APP_ORIGIN", ""), missingKey: missing}, nil
}

func (Config) String() string        { return "GitHub OAuth configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "GitHub OAuth provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) Authorize(params oauth.Authorization) (*url.URL, error) {
	if p.missingKey != "" {
		return nil, oauthwire.NotConfigured(p.missingKey, "GitHub OAuth", SecretDefinitions())
	}
	return p.wire.Authorize(params)
}

func (p *Provider) Verify(ctx context.Context, exchange oauth.Exchange) (oauth.User, error) {
	if p.missingKey != "" {
		return oauth.User{}, oauthwire.NotConfigured(p.missingKey, "GitHub OAuth", SecretDefinitions())
	}
	if exchange.RedirectURI == "" {
		exchange.RedirectURI = p.redirectURI
	}
	token, err := p.wire.AccessToken(ctx, exchange)
	if err != nil {
		return oauth.User{}, err
	}
	type profile struct {
		ID               json.RawMessage
		Login, Name, Bio string
		Avatar           string `json:"avatar_url"`
		Email            string
	}
	data, err := oauthwire.Profile[profile](ctx, p.wire, "", token)
	if err != nil {
		return oauth.User{}, err
	}
	subject := oauthwire.Subject(data.ID)
	if subject == "" {
		return oauth.User{}, oauth.ErrRejected
	}
	user := oauth.User{Subject: subject, Username: data.Login + "@" + Name, Name: data.Name, Bio: data.Bio,
		Avatar: data.Avatar, Email: data.Email, EmailVerified: data.Email != ""}
	type address struct {
		Email             string
		Primary, Verified bool
	}
	if emails, err := oauthwire.Profile[[]address](ctx, p.wire, p.emails, token); err == nil {
		var preferred string
		for _, email := range emails {
			if email.Verified && email.Email != "" {
				if preferred == "" || email.Primary {
					preferred = email.Email
				}
				if email.Primary {
					break
				}
			}
		}
		if preferred != "" {
			user.Email, user.EmailVerified = preferred, true
		}
	}
	return user, nil
}
