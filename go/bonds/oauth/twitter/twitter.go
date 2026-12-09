// Package twitter implements X OAuth 2.0 PKCE and user profiles.
package twitter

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

func New(cfg Config) (*Provider, error) {
	endpoint := oauthwire.EnvOr(cfg.ProfileURL, "OAUTH_TWITTER_USER_URL", "https://api.twitter.com/2/users/me")
	profile, err := url.Parse(endpoint)
	if err != nil || !oauthwire.ValidEndpoint(endpoint) {
		return nil, oauthwire.ErrConfiguration
	}
	query := profile.Query()
	if !query.Has("user.fields") {
		query.Set("user.fields", "description,profile_image_url")
	}
	profile.RawQuery = query.Encode()
	wire, err := oauthwire.New(oauthwire.Config{
		ClientID: oauthwire.EnvOr(cfg.ClientID, "OAUTH_TWITTER_CLIENT_ID", ""), ClientSecret: oauthwire.EnvOr(cfg.ClientSecret, "OAUTH_TWITTER_CLIENT_SECRET", ""),
		AuthorizeURL: oauthwire.EnvOr(cfg.AuthorizeURL, "OAUTH_TWITTER_AUTHORIZE_URL", "https://x.com/i/oauth2/authorize"),
		TokenURL:     oauthwire.EnvOr(cfg.TokenURL, "OAUTH_TWITTER_TOKEN_URL", "https://api.twitter.com/2/oauth2/token"),
		ProfileURL:   profile.String(), Scopes: "users.read tweet.read", TokenBasicAuth: true, Client: cfg.Client,
		DefaultRedirectURI: oauthwire.EnvOr(cfg.RedirectURI, "APP_ORIGIN", ""),
	})
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire}, nil
}

func (Config) String() string        { return "X OAuth configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "X OAuth provider" }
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
		Data struct {
			ID, Username, Name, Description, Email string
			Avatar                                 string `json:"profile_image_url"`
		}
	}
	response, err := oauthwire.Profile[profile](ctx, p.wire, "", token)
	if err != nil {
		return oauth.User{}, err
	}
	data := response.Data
	id := strings.TrimSpace(data.ID)
	if id == "" {
		return oauth.User{}, oauth.ErrRejected
	}
	handle := strings.TrimSpace(data.Username)
	if handle == "" {
		handle = id
	}
	return oauth.User{Subject: id, Username: handle + "@twitter", Name: data.Name, Bio: data.Description,
		Avatar: strings.Replace(data.Avatar, "_normal", "_400x400", 1), Email: data.Email}, nil
}
