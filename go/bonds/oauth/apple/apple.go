// Package apple implements Sign in with Apple authorization and identity verification.
package apple

import (
	"cmp"
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"strings"
	"time"

	jwt "github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const (
	// ServerName is the OAuth provider identifier for Sign in with Apple.
	ServerName = "apple"
	// Issuer is the expected iss claim for Apple-issued ID tokens.
	Issuer = "https://appleid.apple.com"
	// DefaultScope is the default OAuth scope requested from Apple.
	DefaultScope = "name email"
	// DefaultAuthorizeURL is Apple's authorization endpoint.
	DefaultAuthorizeURL = Issuer + "/auth/authorize"
	// DefaultTokenURL is Apple's token endpoint.
	DefaultTokenURL = Issuer + "/auth/token"
	// DefaultJWKSURL is Apple's public signing keys endpoint.
	DefaultJWKSURL = Issuer + "/auth/keys"
	// JWKSCacheTTL is how long Apple's public signing keys remain cached.
	JWKSCacheTTL = time.Hour

	issuer = Issuer
)

var scopeRequiresFormPost = regexp.MustCompile(`\b(name|email)\b`)

// AuthorizationOptions configures the full Sign in with Apple authorization URL
// with response_type="code id_token" and optional scope, nonce, and response_mode.
type AuthorizationOptions struct {
	State        string
	RedirectURI  string
	Scope        string
	Nonce        string
	ResponseMode string
}

// IDTokenClaims represents the verified payload of an Apple-issued ID token.
type IDTokenClaims struct {
	Issuer         string
	Audience       string
	Subject        string
	IssuedAt       time.Time
	ExpiresAt      time.Time
	Nonce          string
	NonceSupported *bool
	Email          string
	EmailVerified  bool
	PrivateEmail   bool
	RealUserStatus *int
}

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
var _ oauth.FormPostAuthorizer = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	authorizeURL := oauthwire.EnvOr("", "OAUTH_APPLE_AUTHORIZE_URL", issuer+"/auth/authorize")
	tokenURL := oauthwire.EnvOr("", "OAUTH_APPLE_TOKEN_URL", issuer+"/auth/token")
	jwksURL := oauthwire.EnvOr("", "OAUTH_APPLE_JWKS_URL", issuer+"/auth/keys")
	cfg.AuthorizeURL = cmp.Or(cfg.AuthorizeURL, authorizeURL)
	cfg.TokenURL = cmp.Or(cfg.TokenURL, tokenURL)
	cfg.JWKSURL = cmp.Or(cfg.JWKSURL, jwksURL)
	configuredID := oauthwire.EnvOr("", clientIDKey, "")
	if cfg.HTTP == nil && cfg.AuthorizeURL == authorizeURL && cfg.TokenURL == tokenURL && cfg.JWKSURL == jwksURL &&
		(cfg.ClientID == "" || cfg.ClientID == configuredID) {
		cfg.ClientID = cmp.Or(cfg.ClientID, configuredID)
		if cfg.TeamID == "" && cfg.KeyID == "" && cfg.PrivateKey == "" {
			cfg.ClientSecret = oauthwire.EnvOr(cfg.ClientSecret, "OAUTH_APPLE_CLIENT_SECRET", "")
		}
		cfg.TeamID = oauthwire.EnvOr(cfg.TeamID, teamIDKey, "")
		cfg.KeyID = oauthwire.EnvOr(cfg.KeyID, signingIDKey, "")
		cfg.PrivateKey = oauthwire.EnvOr(cfg.PrivateKey, privateKeyName, "")
	}
	if cfg.ClientID == "" {
		return nil, oauthwire.NotConfigured(clientIDKey, "Sign in with Apple", SecretDefinitions())
	}
	if !oauthwire.ValidEndpoint(cfg.AuthorizeURL) || !oauthwire.ValidEndpoint(cfg.TokenURL) || !oauthwire.ValidEndpoint(cfg.JWKSURL) {
		return nil, oauthwire.ErrConfiguration
	}
	var private *ecdsa.PrivateKey
	if cfg.ClientSecret == "" {
		for _, required := range []struct{ key, value string }{
			{teamIDKey, cfg.TeamID}, {signingIDKey, cfg.KeyID}, {privateKeyName, cfg.PrivateKey},
		} {
			if required.value == "" {
				return nil, oauthwire.NotConfigured(required.key, "Sign in with Apple", SecretDefinitions())
			}
		}
		key, err := parseClientKey(cfg.PrivateKey)
		if err != nil {
			return nil, err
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
func (*Provider) UsesFormPost() bool { return true }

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
	fields.Set("scope", DefaultScope)
	fields.Set("state", params.State)
	address.RawQuery = fields.Encode()
	return address, nil
}

// AuthorizationURL builds the Sign in with Apple authorization URL with
// response_type="code id_token", optional nonce, custom scope, and response mode.
// When ResponseMode is empty, it selects "form_post" if scope includes "name" or
// "email" and "query" otherwise.
func (p *Provider) AuthorizationURL(opts AuthorizationOptions) (*url.URL, error) {
	if strings.TrimSpace(opts.State) == "" || !oauthwire.ValidEndpoint(opts.RedirectURI) {
		return nil, oauthwire.ErrConfiguration
	}
	scope := opts.Scope
	if scope == "" {
		scope = DefaultScope
	}
	responseMode := opts.ResponseMode
	if responseMode == "" {
		if scopeRequiresFormPost.MatchString(scope) {
			responseMode = "form_post"
		} else {
			responseMode = "query"
		}
	} else if responseMode != "query" && responseMode != "fragment" && responseMode != "form_post" {
		return nil, oauthwire.ErrConfiguration
	}
	address, err := url.Parse(p.authorizeURL)
	if err != nil {
		return nil, oauthwire.ErrConfiguration
	}
	fields := address.Query()
	fields.Set("client_id", p.clientID)
	fields.Set("redirect_uri", opts.RedirectURI)
	fields.Set("response_type", "code id_token")
	fields.Set("response_mode", responseMode)
	fields.Set("scope", scope)
	fields.Set("state", opts.State)
	if opts.Nonce != "" {
		fields.Set("nonce", opts.Nonce)
	}
	address.RawQuery = fields.Encode()
	return address, nil
}

func (p *Provider) Verify(ctx context.Context, exchange oauth.Exchange) (oauth.User, error) {
	tokens, err := p.ExchangeCode(ctx, exchange.Code, exchange.RedirectURI)
	if err != nil {
		return oauth.User{}, err
	}
	return p.identity(ctx, tokens.IDToken)
}

func (p *Provider) secret() (string, error) {
	if p.clientSecret != "" {
		return p.clientSecret, nil
	}
	return signClientSecret(p.private, p.teamID, p.clientID, p.keyID, p.clock(), DefaultClientSecretLifetime)
}

type rawIdentityClaims struct {
	jwt.RegisteredClaims
	Nonce          string          `json:"nonce,omitempty"`
	NonceSupported *bool           `json:"nonce_supported,omitempty"`
	Email          string          `json:"email,omitempty"`
	EmailVerified  json.RawMessage `json:"email_verified,omitempty"`
	PrivateEmail   json.RawMessage `json:"is_private_email,omitempty"`
	RealUserStatus *int            `json:"real_user_status,omitempty"`
}

func parseAppleBool(raw json.RawMessage) bool {
	return string(raw) == "true" || string(raw) == `"true"`
}

func (p *Provider) verifyIDTokenRaw(ctx context.Context, raw string) (rawIdentityClaims, error) {
	if raw == "" || len(raw) > 32<<10 {
		return rawIdentityClaims{}, ErrIdentity
	}
	var claims rawIdentityClaims
	parsed, err := jwt.ParseWithClaims(raw, &claims, func(token *jwt.Token) (any, error) {
		id, _ := token.Header["kid"].(string)
		return p.keys.get(ctx, id)
	}, jwt.WithValidMethods([]string{"RS256"}), jwt.WithIssuer(issuer), jwt.WithAudience(p.clientID), jwt.WithExpirationRequired(),
		jwt.WithIssuedAt(), jwt.WithTimeFunc(p.clock), jwt.WithLeeway(30*time.Second))
	if ctx.Err() != nil {
		return rawIdentityClaims{}, ctx.Err()
	}
	if err != nil || !parsed.Valid || strings.TrimSpace(claims.Subject) == "" ||
		claims.IssuedAt == nil || claims.ExpiresAt == nil ||
		len(claims.Audience) != 1 || claims.Audience[0] != p.clientID {
		return rawIdentityClaims{}, ErrIdentity
	}
	return claims, nil
}

// VerifyIDToken verifies an Apple-issued RS256 ID token against Apple's JWKS,
// issuer, audience, issuance time, and expiration, and returns the decoded claims.
func (p *Provider) VerifyIDToken(ctx context.Context, idToken string) (IDTokenClaims, error) {
	claims, err := p.verifyIDTokenRaw(ctx, idToken)
	if err != nil {
		return IDTokenClaims{}, err
	}
	return IDTokenClaims{
		Issuer:         claims.Issuer,
		Audience:       p.clientID,
		Subject:        claims.Subject,
		IssuedAt:       claims.IssuedAt.Time,
		ExpiresAt:      claims.ExpiresAt.Time,
		Nonce:          claims.Nonce,
		NonceSupported: claims.NonceSupported,
		Email:          claims.Email,
		EmailVerified:  parseAppleBool(claims.EmailVerified),
		PrivateEmail:   parseAppleBool(claims.PrivateEmail),
		RealUserStatus: claims.RealUserStatus,
	}, nil
}

// GetUserInfo verifies an Apple-issued ID token and returns the decoded identity
// claims. Apple has no separate userinfo endpoint; the ID token carries the user info.
func (p *Provider) GetUserInfo(ctx context.Context, idToken string) (IDTokenClaims, error) {
	return p.VerifyIDToken(ctx, idToken)
}

func (p *Provider) identity(ctx context.Context, raw string) (oauth.User, error) {
	claims, err := p.verifyIDTokenRaw(ctx, raw)
	if err != nil {
		return oauth.User{}, err
	}
	handle := claims.Email
	if handle == "" {
		handle = claims.Subject
	}
	verified := parseAppleBool(claims.EmailVerified)
	// Persist the verified identity fields without the authorization nonce or tokens.
	type persistedIdentityClaims struct {
		jwt.RegisteredClaims
		Email          string          `json:"email,omitempty"`
		EmailVerified  json.RawMessage `json:"email_verified,omitempty"`
		PrivateEmail   json.RawMessage `json:"is_private_email,omitempty"`
		RealUserStatus *int            `json:"real_user_status,omitempty"`
		Audience       string          `json:"aud"`
	}
	profile, err := json.Marshal(persistedIdentityClaims{
		RegisteredClaims: claims.RegisteredClaims,
		Email:            claims.Email,
		EmailVerified:    claims.EmailVerified,
		PrivateEmail:     claims.PrivateEmail,
		RealUserStatus:   claims.RealUserStatus,
		Audience:         p.clientID,
	})
	if err != nil {
		return oauth.User{}, ErrIdentity
	}
	return oauth.User{Subject: claims.Subject, Username: handle + "@" + ServerName, Email: claims.Email,
		EmailVerified: claims.Email != "" && verified, ProfileData: oauth.NewProfileData(profile)}, nil
}
