// Package microsoft implements Microsoft Entra OAuth and Graph user profiles.
package microsoft

import (
	"context"
	"net/url"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

var tenant = regexp.MustCompile(`^[A-Za-z0-9._-]{1,253}$`)

type Config struct {
	ClientID, TenantID                 string
	ClientSecret                       string `json:"-"`
	AuthorizeURL, TokenURL, ProfileURL string
	RedirectURI                        string
	Client                             httpclient.Client `json:"-"`
}

type Provider struct{ wire oauthwire.Client }

var _ oauth.Provider = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	tenantID := oauthwire.EnvOr(cfg.TenantID, "OAUTH_MICROSOFT_TENANT_ID", "common")
	if !tenant.MatchString(tenantID) || tenantID == "." || tenantID == ".." {
		return nil, oauthwire.ErrConfiguration
	}
	base := "https://login.microsoftonline.com/" + tenantID + "/oauth2/v2.0"
	wire, err := oauthwire.New(oauthwire.Config{
		ClientID: oauthwire.EnvOr(cfg.ClientID, "OAUTH_MICROSOFT_CLIENT_ID", ""), ClientSecret: oauthwire.EnvOr(cfg.ClientSecret, "OAUTH_MICROSOFT_CLIENT_SECRET", ""),
		AuthorizeURL:       oauthwire.EnvOr(cfg.AuthorizeURL, "OAUTH_MICROSOFT_AUTHORIZE_URL", base+"/authorize"),
		TokenURL:           oauthwire.EnvOr(cfg.TokenURL, "OAUTH_MICROSOFT_TOKEN_URL", base+"/token"),
		ProfileURL:         oauthwire.EnvOr(cfg.ProfileURL, "OAUTH_MICROSOFT_USER_URL", "https://graph.microsoft.com/v1.0/me"),
		DefaultRedirectURI: oauthwire.EnvOr(cfg.RedirectURI, "APP_ORIGIN", ""),
		Scopes:             "openid email profile User.Read", Client: cfg.Client,
	})
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire}, nil
}

func (Config) String() string        { return "Microsoft OAuth configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "Microsoft OAuth provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) Authorize(params oauth.Authorization) (*url.URL, error) {
	address, err := p.wire.Authorize(params)
	if err != nil {
		return nil, err
	}
	query := address.Query()
	query.Set("response_mode", "query")
	address.RawQuery = query.Encode()
	return address, nil
}

func (p *Provider) Verify(ctx context.Context, exchange oauth.Exchange) (oauth.User, error) {
	token, err := p.wire.AccessToken(ctx, exchange)
	if err != nil {
		return oauth.User{}, err
	}
	type profile struct {
		ID, Mail, UserPrincipalName     string
		DisplayName, GivenName, Surname string
	}
	data, err := oauthwire.Profile[profile](ctx, p.wire, "", token)
	if err != nil {
		return oauth.User{}, err
	}
	id := strings.TrimSpace(data.ID)
	if id == "" {
		return oauth.User{}, oauth.ErrRejected
	}
	email, name := data.Mail, data.DisplayName
	if email == "" {
		email = data.UserPrincipalName
	}
	if name == "" {
		name = strings.TrimSpace(data.GivenName + " " + data.Surname)
	}
	handle := email
	if handle == "" {
		handle = id
	}
	// Graph does not attest that either address is an owned mailbox.
	return oauth.User{Subject: id, Username: handle + "@microsoft", Name: name, Email: email}, nil
}
