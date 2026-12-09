// Package github implements GitHub OAuth and verified mailbox discovery.
package github

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const Name = "github"

type Config struct {
	ClientID     string
	ClientSecret string `json:"-"`
	// Endpoint or client overrides require explicit credentials unless their URLs
	// match the deployment's configured endpoints.
	AuthorizeURL string            `json:"-"`
	TokenURL     string            `json:"-"`
	ProfileURL   string            `json:"-"`
	EmailURL     string            `json:"-"`
	RedirectURI  string            `json:"-"`
	Client       httpclient.Client `json:"-"`
}

type Provider struct {
	wire       oauthwire.Client
	emails     string
	missingKey string
}

var _ oauth.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	deploymentAuthorize := oauthwire.EnvOr("", "OAUTH_GITHUB_AUTHORIZE_URL", "https://github.com/login/oauth/authorize")
	deploymentToken := oauthwire.EnvOr("", "OAUTH_GITHUB_TOKEN_URL", "https://github.com/login/oauth/access_token")
	deploymentProfile := oauthwire.EnvOr("", "OAUTH_GITHUB_USER_URL", "https://api.github.com/user")
	deploymentEmails := oauthwire.EnvOr("", "OAUTH_GITHUB_EMAILS_URL", "")
	authorizeURL := cmp.Or(config.AuthorizeURL, deploymentAuthorize)
	tokenURL := cmp.Or(config.TokenURL, deploymentToken)
	profileURL := cmp.Or(config.ProfileURL, deploymentProfile)
	profile, err := url.Parse(profileURL)
	if err != nil {
		return nil, errors.New("github OAuth: invalid profile endpoint")
	}
	profile.RawPath = strings.TrimRight(profile.EscapedPath(), "/") + "/emails"
	profile.Path = strings.TrimRight(profile.Path, "/") + "/emails"
	deploymentEmailMatches := config.EmailURL == "" || config.EmailURL == cmp.Or(deploymentEmails, profile.String())
	emails := cmp.Or(config.EmailURL, deploymentEmails, profile.String())
	if !oauthwire.ValidEndpoint(emails) {
		return nil, errors.New("github OAuth: invalid email endpoint")
	}
	id, secret := config.ClientID, config.ClientSecret
	if config.Client == nil && authorizeURL == deploymentAuthorize && tokenURL == deploymentToken &&
		profileURL == deploymentProfile && deploymentEmailMatches {
		id = oauthwire.EnvOr(id, clientIDKey, "")
		secret = oauthwire.EnvOr(secret, clientSecretKey, "")
	}
	missing := ""
	if id == "" {
		missing = clientIDKey
	} else if secret == "" {
		missing = clientSecretKey
	}
	wire, err := oauthwire.New(oauthwire.Config{
		ClientID: id, ClientSecret: secret,
		AuthorizeURL:       authorizeURL,
		TokenURL:           tokenURL,
		ProfileURL:         profileURL,
		DefaultRedirectURI: oauthwire.EnvOr(config.RedirectURI, "APP_ORIGIN", ""),
		Scopes:             "read:user user:email", Client: config.Client, Timeout: 15 * time.Second,
	})
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, emails: emails, missingKey: missing}, nil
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
	token, err := p.wire.AccessToken(ctx, exchange)
	if err != nil {
		return oauth.User{}, err
	}
	type profile struct {
		ID, Login, Name, Bio, Email json.RawMessage
		Avatar                      json.RawMessage `json:"avatar_url"`
	}
	data, err := oauthwire.Profile[profile](ctx, p.wire, "", token)
	if err != nil {
		return oauth.User{}, err
	}
	subject := oauthwire.Subject(data.ID)
	if subject == "" {
		return oauth.User{}, oauthwire.ErrUpstream
	}
	login := textField(data.Login)
	if login == "" {
		login = subject
	}
	publicEmail := textField(data.Email)
	user := oauth.User{Subject: subject, Username: login + "@" + Name, Name: textField(data.Name), Bio: textField(data.Bio),
		Avatar: textField(data.Avatar), Email: publicEmail, EmailVerified: publicEmail != ""}
	type address struct {
		Email, Primary, Verified json.RawMessage
	}
	if emails, err := oauthwire.Profile[[]json.RawMessage](ctx, p.wire, p.emails, token); err == nil {
		var preferred string
		for _, raw := range emails {
			var item address
			if json.Unmarshal(raw, &item) != nil {
				continue
			}
			email := textField(item.Email)
			if string(item.Verified) == "true" && email != "" {
				primary := string(item.Primary) == "true"
				if preferred == "" || primary {
					preferred = email
				}
				if primary {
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

func textField(raw json.RawMessage) string {
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return ""
	}
	return value
}
