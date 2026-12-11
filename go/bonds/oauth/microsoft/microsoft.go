// Package microsoft implements Microsoft Entra OAuth and Graph user profiles.
package microsoft

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const (
	Name         = "microsoft"
	DefaultScope = "openid email profile User.Read"
	GraphMeURL   = "https://graph.microsoft.com/v1.0/me"
)

var tenant = regexp.MustCompile(`^[A-Za-z0-9._-]{1,253}$`)

type Config struct {
	ClientID, TenantID, DefaultScope            string
	ClientSecret                                string `json:"-"`
	AuthorizeURL, TokenURL, ProfileURL, JWKSURL string
	RedirectURI                                 string
	Client                                      httpclient.Client `json:"-"`
	Registry                                    *bond.Registry    `json:"-"`
	Clock                                       func() time.Time  `json:"-"`
}

type Provider struct {
	wire             oauthwire.Client
	tenant, audience string
	keys             *signingKeys
	clock            func() time.Time
	registry         *bond.Registry
	missingKey       string
}

type Tokens = oauthwire.TokenSet

type UserInfo struct {
	ID      string `json:"id"`
	Email   string `json:"email,omitempty"`
	Name    string `json:"name,omitempty"`
	Picture string `json:"picture,omitempty"`
}

var _ oauth.Provider = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	tenantID := oauthwire.EnvOr(cfg.TenantID, "OAUTH_MICROSOFT_TENANT_ID", "common")
	if !tenant.MatchString(tenantID) || tenantID == "." || tenantID == ".." {
		return nil, oauthwire.ErrConfiguration
	}
	base := "https://login.microsoftonline.com/" + tenantID
	deployAuth := oauthwire.EnvOr("", "OAUTH_MICROSOFT_AUTHORIZE_URL", base+"/oauth2/v2.0/authorize")
	deployToken := oauthwire.EnvOr("", "OAUTH_MICROSOFT_TOKEN_URL", base+"/oauth2/v2.0/token")
	deployProfile := oauthwire.EnvOr("", "OAUTH_MICROSOFT_USER_URL", GraphMeURL)
	deployJWKS := oauthwire.EnvOr("", "OAUTH_MICROSOFT_JWKS_URL", JWKSURLFor(tenantID))
	settings := oauthwire.Config{
		ClientID: cfg.ClientID, ClientSecret: cfg.ClientSecret, Client: cfg.Client,
		AuthorizeURL: cmp.Or(cfg.AuthorizeURL, deployAuth), TokenURL: cmp.Or(cfg.TokenURL, deployToken),
		ProfileURL: cmp.Or(cfg.ProfileURL, deployProfile), DefaultRedirectURI: oauthwire.EnvOr(cfg.RedirectURI, "APP_ORIGIN", ""),
		Scopes: cmp.Or(cfg.DefaultScope, DefaultScope),
	}
	keysURL := cmp.Or(cfg.JWKSURL, deployJWKS)
	if !oauthwire.ValidEndpoint(keysURL) {
		return nil, oauthwire.ErrConfiguration
	}
	if cfg.Client == nil && settings.AuthorizeURL == deployAuth && settings.TokenURL == deployToken && settings.ProfileURL == deployProfile && keysURL == deployJWKS {
		settings.ClientID = oauthwire.EnvOr(settings.ClientID, "OAUTH_MICROSOFT_CLIENT_ID", "")
		settings.ClientSecret = oauthwire.EnvOr(settings.ClientSecret, "OAUTH_MICROSOFT_CLIENT_SECRET", "")
	}
	if settings.Client == nil {
		var err error
		settings.Client, err = nethttp.New(nethttp.Config{Timeout: 15 * time.Second, MaxResponseBytes: 512 << 10, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	wire, err := oauthwire.New(settings)
	if err != nil {
		return nil, err
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	missing := ""
	if settings.ClientID == "" {
		missing = "OAUTH_MICROSOFT_CLIENT_ID"
	} else if settings.ClientSecret == "" {
		missing = "OAUTH_MICROSOFT_CLIENT_SECRET"
	}
	return &Provider{wire: wire, tenant: tenantID, audience: settings.ClientID, clock: cfg.Clock, registry: cfg.Registry, missingKey: missing,
		keys: &signingKeys{endpoint: keysURL, client: settings.Client, clock: cfg.Clock}}, nil
}

func (Config) String() string        { return "Microsoft OAuth configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "Microsoft OAuth provider" }
func (p *Provider) GoString() string { return p.String() }
func (*Provider) Name() string       { return Name }

func (p *Provider) Authorize(params oauth.Authorization) (*url.URL, error) {
	return p.AuthorizationURL(params, "")
}

func (p *Provider) AuthorizationURL(params oauth.Authorization, scopes string) (*url.URL, error) {
	if p.missingKey != "" {
		return nil, oauthwire.NotConfigured(p.missingKey, "Microsoft OAuth", SecretDefinitions())
	}
	address, err := p.wire.AuthorizeWithScope(params, scopes)
	if err != nil {
		return nil, err
	}
	query := address.Query()
	query.Set("response_mode", "query")
	address.RawQuery = query.Encode()
	return address, nil
}

func (p *Provider) ExchangeCodeForTokens(ctx context.Context, exchange oauth.Exchange) (Tokens, error) {
	tokens, err := p.wire.ExchangeTokens(ctx, exchange)
	p.report(ctx, "exchangeCodeForTokens", err)
	return tokens, err
}

func (p *Provider) RefreshAccessToken(ctx context.Context, token string) (Tokens, error) {
	tokens, err := p.wire.RefreshTokens(ctx, token)
	p.report(ctx, "refreshAccessToken", err)
	return tokens, err
}

func (p *Provider) GetUserInfo(ctx context.Context, accessToken string) (UserInfo, error) {
	if !oauthwire.ValidBearerToken(accessToken) {
		return UserInfo{}, oauthwire.ErrUpstream
	}
	data, err := oauthwire.Profile[oauthwire.Fields](ctx, p.wire, "", accessToken)
	if err != nil {
		p.report(ctx, "getUserInfo", err)
		return UserInfo{}, err
	}
	id := data.Text("id")
	if strings.TrimSpace(id) == "" {
		p.report(ctx, "getUserInfo", oauthwire.ErrUpstream)
		return UserInfo{}, oauthwire.ErrUpstream
	}
	return UserInfo{ID: id, Email: cmp.Or(data.Text("mail"), data.Text("userPrincipalName")),
		Name: cmp.Or(data.Text("displayName"), strings.TrimSpace(data.Text("givenName")+" "+data.Text("surname")))}, nil
}

func (p *Provider) Verify(ctx context.Context, exchange oauth.Exchange) (oauth.User, error) {
	tokens, err := p.ExchangeCodeForTokens(ctx, exchange)
	if err != nil {
		return oauth.User{}, err
	}
	info, err := p.GetUserInfo(ctx, tokens.AccessToken)
	if err != nil {
		return oauth.User{}, err
	}
	profile, err := json.Marshal(info)
	if err != nil {
		return oauth.User{}, oauthwire.ErrUpstream
	}
	return oauth.User{Subject: info.ID, Username: cmp.Or(info.Email, info.ID) + "@" + Name, Name: info.Name, Email: info.Email,
		ProfileData: oauth.NewProfileData(profile)}, nil
}

func (p *Provider) report(ctx context.Context, operation string, err error) {
	if err == nil {
		return
	}
	classification := "OAuthTransportError"
	if errors.Is(err, oauthwire.ErrConfiguration) {
		classification = "OAuthConfigurationError"
	} else if errors.Is(err, oauth.ErrRejected) {
		classification = "OAuthGrantRejected"
	}
	analytics.TrackBondFailure(ctx, p.registry, analytics.BondFailure{Bond: "oauth-microsoft", Operation: operation, ErrorName: classification})
}
