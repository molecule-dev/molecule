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

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const Name = "github"

type Config struct {
	ClientID     string
	ClientSecret string `json:"-"`
	// Endpoints outside the deployment configuration and custom clients require
	// credentials supplied on this config.
	AuthorizeURL string            `json:"-"`
	TokenURL     string            `json:"-"`
	ProfileURL   string            `json:"-"`
	EmailURL     string            `json:"-"`
	RedirectURI  string            `json:"-"`
	Client       httpclient.Client `json:"-"`
	Registry     *bond.Registry    `json:"-"`
}

type Provider struct {
	wire       oauthwire.Client
	emails     string
	missingKey string
	registry   *bond.Registry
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
	defaultEmails := profile.String()
	if profileURL == deploymentProfile {
		defaultEmails = cmp.Or(deploymentEmails, defaultEmails)
	}
	emails := cmp.Or(config.EmailURL, defaultEmails)
	if !oauthwire.ValidEndpoint(emails) {
		return nil, errors.New("github OAuth: invalid email endpoint")
	}
	id, secret := config.ClientID, config.ClientSecret
	if config.Client == nil && authorizeURL == deploymentAuthorize && tokenURL == deploymentToken &&
		profileURL == deploymentProfile && emails == defaultEmails {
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
	return &Provider{wire: wire, emails: emails, missingKey: missing, registry: config.Registry}, nil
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
	const exchangeOperation, profileOperation = "exchangeCodeForTokens", "getUserInfo"
	if p.missingKey != "" {
		p.trackFailure(ctx, exchangeOperation, "OAuthConfigurationError")
		return oauth.User{}, oauthwire.NotConfigured(p.missingKey, "GitHub OAuth", SecretDefinitions())
	}
	token, err := p.wire.AccessToken(ctx, exchange)
	if err != nil {
		class := "OAuthTransportError"
		if errors.Is(err, oauth.ErrRejected) {
			class = "OAuthGrantRejected"
		}
		p.trackFailure(ctx, exchangeOperation, class)
		return oauth.User{}, err
	}
	type profile struct {
		ID, Login, Name, Bio, Email json.RawMessage
		Avatar                      json.RawMessage `json:"avatar_url"`
	}
	raw, err := oauthwire.Profile[json.RawMessage](ctx, p.wire, "", token)
	if err != nil {
		p.trackFailure(ctx, profileOperation, "OAuthTransportError")
		return oauth.User{}, err
	}
	var data profile
	if json.Unmarshal(raw, &data) != nil {
		p.trackFailure(ctx, profileOperation, "OAuthResponseError")
		return oauth.User{}, oauthwire.ErrUpstream
	}
	subject := oauthwire.Subject(data.ID)
	if subject == "" {
		p.trackFailure(ctx, profileOperation, "OAuthResponseError")
		return oauth.User{}, oauthwire.ErrUpstream
	}
	login := textField(data.Login)
	if login == "" {
		login = subject
	}
	publicEmail := textField(data.Email)
	user := oauth.User{Subject: subject, Username: login + "@" + Name, Name: textField(data.Name), Bio: textField(data.Bio),
		Avatar: textField(data.Avatar), Email: publicEmail, EmailVerified: publicEmail != "", ProfileData: oauth.NewProfileData(raw)}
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
	} else {
		p.trackFailure(ctx, "getEmails", "Error")
	}
	return user, nil
}

func (p *Provider) trackFailure(ctx context.Context, operation, class string) {
	analytics.TrackBondFailure(ctx, p.registry, analytics.BondFailure{Bond: "oauth-github", Operation: operation, ErrorName: class})
}

func textField(raw json.RawMessage) string {
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return ""
	}
	return value
}
