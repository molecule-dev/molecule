// Package apple implements Sign in with Apple authorization and identity verification.
package apple

import (
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	jwt "github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const issuer = "https://appleid.apple.com"

var ErrIdentity = errors.New("apple oauth: identity token could not be verified")

type Config struct {
	ClientID, TeamID, KeyID         string
	ClientSecret, PrivateKey        string `json:"-"`
	AuthorizeURL, TokenURL, JWKSURL string
	RedirectURI                     string
	Clock                           func() time.Time  `json:"-"`
	HTTP                            httpclient.Client `json:"-"`
}

type Provider struct {
	clientID     string
	clientSecret string
	teamID       string
	keyID        string
	private      *ecdsa.PrivateKey
	authorizeURL string
	tokenURL     string
	redirectURI  string
	clock        func() time.Time
	http         httpclient.Client
	keys         *keyCache
}

var _ oauth.Provider = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	cfg.ClientID = oauthwire.EnvOr(cfg.ClientID, clientIDKey, "")
	cfg.ClientSecret = oauthwire.EnvOr(cfg.ClientSecret, "OAUTH_APPLE_CLIENT_SECRET", "")
	cfg.AuthorizeURL = oauthwire.EnvOr(cfg.AuthorizeURL, "OAUTH_APPLE_AUTHORIZE_URL", issuer+"/auth/authorize")
	cfg.TokenURL = oauthwire.EnvOr(cfg.TokenURL, "OAUTH_APPLE_TOKEN_URL", issuer+"/auth/token")
	cfg.JWKSURL = oauthwire.EnvOr(cfg.JWKSURL, "OAUTH_APPLE_JWKS_URL", issuer+"/auth/keys")
	if cfg.ClientID == "" {
		return nil, oauthwire.NotConfigured(clientIDKey, "Sign in with Apple", SecretDefinitions())
	}
	if !oauthwire.ValidEndpoint(cfg.AuthorizeURL) || !oauthwire.ValidEndpoint(cfg.TokenURL) || !oauthwire.ValidEndpoint(cfg.JWKSURL) {
		return nil, oauthwire.ErrConfiguration
	}
	var private *ecdsa.PrivateKey
	if cfg.ClientSecret == "" {
		cfg.TeamID = oauthwire.EnvOr(cfg.TeamID, teamIDKey, "")
		cfg.KeyID = oauthwire.EnvOr(cfg.KeyID, signingIDKey, "")
		cfg.PrivateKey = oauthwire.EnvOr(cfg.PrivateKey, privateKeyName, "")
		for _, required := range []struct{ key, value string }{
			{teamIDKey, cfg.TeamID}, {signingIDKey, cfg.KeyID}, {privateKeyName, cfg.PrivateKey},
		} {
			if required.value == "" {
				return nil, oauthwire.NotConfigured(required.key, "Sign in with Apple", SecretDefinitions())
			}
		}
		key, err := jwt.ParseECPrivateKeyFromPEM([]byte(strings.ReplaceAll(cfg.PrivateKey, `\n`, "\n")))
		if err != nil || key == nil || key.Curve.Params().BitSize != 256 {
			return nil, oauthwire.ErrConfiguration
		}
		private = key
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	if cfg.HTTP == nil {
		var err error
		cfg.HTTP, err = nethttp.New(nethttp.Config{Timeout: 15 * time.Second, MaxResponseBytes: 512 << 10, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	return &Provider{clientID: cfg.ClientID, clientSecret: cfg.ClientSecret, teamID: cfg.TeamID, keyID: cfg.KeyID, private: private,
		authorizeURL: cfg.AuthorizeURL, tokenURL: cfg.TokenURL, redirectURI: oauthwire.EnvOr(cfg.RedirectURI, "APP_ORIGIN", ""), clock: cfg.Clock, http: cfg.HTTP,
		keys: &keyCache{endpoint: cfg.JWKSURL, http: cfg.HTTP, clock: cfg.Clock}}, nil
}

func (Config) String() string        { return "Sign in with Apple configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "Sign in with Apple provider" }
func (p *Provider) GoString() string { return p.String() }

// Authorize requires an application callback that can accept Apple's form POST.
// Apple omits PKCE support. The application still verifies its own one-use state.
func (p *Provider) Authorize(params oauth.Authorization) (*url.URL, error) {
	if params.RedirectURI == "" {
		params.RedirectURI = p.redirectURI
	}
	if strings.TrimSpace(params.State) == "" || !oauthwire.ValidEndpoint(params.RedirectURI) {
		return nil, oauthwire.ErrConfiguration
	}
	address, err := url.Parse(p.authorizeURL)
	if err != nil {
		return nil, oauthwire.ErrConfiguration
	}
	fields := address.Query()
	fields.Set("client_id", p.clientID)
	fields.Set("redirect_uri", params.RedirectURI)
	fields.Set("response_type", "code")
	fields.Set("response_mode", "form_post")
	fields.Set("scope", "name email")
	fields.Set("state", params.State)
	address.RawQuery = fields.Encode()
	return address, nil
}

func (p *Provider) Verify(ctx context.Context, exchange oauth.Exchange) (oauth.User, error) {
	if exchange.RedirectURI == "" {
		exchange.RedirectURI = p.redirectURI
	}
	if exchange.Code == "" || len(exchange.Code) > 4096 || !oauthwire.ValidEndpoint(exchange.RedirectURI) {
		return oauth.User{}, oauth.ErrRejected
	}
	secret, err := p.secret()
	if err != nil {
		return oauth.User{}, err
	}
	values := url.Values{"client_id": {p.clientID}, "client_secret": {secret}, "grant_type": {"authorization_code"},
		"code": {exchange.Code}, "redirect_uri": {exchange.RedirectURI}}
	response, err := p.http.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: p.tokenURL, Body: values.Encode(),
		Header: http.Header{"Accept": {"application/json"}, "Content-Type": {"application/x-www-form-urlencoded"}}})
	if ctx.Err() != nil {
		return oauth.User{}, ctx.Err()
	}
	var result struct {
		IDToken string `json:"id_token"`
		Error   string `json:"error"`
	}
	if json.Unmarshal(response.Body, &result) != nil {
		return oauth.User{}, oauthwire.ErrUpstream
	}
	if response.Status == 400 && result.Error == "invalid_grant" {
		return oauth.User{}, oauth.ErrRejected
	}
	if err != nil || response.Status < 200 || response.Status >= 300 || result.Error != "" {
		return oauth.User{}, oauthwire.ErrUpstream
	}
	return p.identity(ctx, result.IDToken)
}

func (p *Provider) secret() (string, error) {
	if p.clientSecret != "" {
		return p.clientSecret, nil
	}
	now := p.clock()
	token := jwt.NewWithClaims(jwt.SigningMethodES256, jwt.MapClaims{
		"iss": p.teamID, "sub": p.clientID, "aud": issuer,
		"iat": now.Unix(), "exp": now.Add(5 * time.Minute).Unix(),
	})
	token.Header["kid"] = p.keyID
	encoded, err := token.SignedString(p.private)
	if err != nil {
		return "", oauthwire.ErrConfiguration
	}
	return encoded, nil
}

func (p *Provider) identity(ctx context.Context, raw string) (oauth.User, error) {
	if raw == "" || len(raw) > 32<<10 {
		return oauth.User{}, ErrIdentity
	}
	var claims struct {
		jwt.RegisteredClaims
		Email         string          `json:"email"`
		EmailVerified json.RawMessage `json:"email_verified"`
	}
	parsed, err := jwt.ParseWithClaims(raw, &claims, func(token *jwt.Token) (any, error) {
		id, _ := token.Header["kid"].(string)
		return p.keys.get(ctx, id)
	}, jwt.WithValidMethods([]string{"RS256"}), jwt.WithIssuer(issuer), jwt.WithAudience(p.clientID), jwt.WithExpirationRequired(),
		jwt.WithIssuedAt(), jwt.WithTimeFunc(p.clock), jwt.WithLeeway(30*time.Second))
	if ctx.Err() != nil {
		return oauth.User{}, ctx.Err()
	}
	if err != nil || !parsed.Valid || strings.TrimSpace(claims.Subject) == "" || claims.IssuedAt == nil {
		return oauth.User{}, ErrIdentity
	}
	handle := claims.Email
	if handle == "" {
		handle = claims.Subject
	}
	verified := string(claims.EmailVerified) == "true" || string(claims.EmailVerified) == `"true"`
	return oauth.User{Subject: claims.Subject, Username: handle + "@apple", Email: claims.Email,
		EmailVerified: claims.Email != "" && verified}, nil
}
