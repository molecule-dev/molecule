package apple

import (
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"time"

	jwt "github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

const (
	// DefaultClientSecretLifetime is the default validity of the signed JWT.
	DefaultClientSecretLifetime = 5 * time.Minute
	// MaxClientSecretLifetime is the largest validity Apple accepts.
	MaxClientSecretLifetime = 15777000 * time.Second
)

// Tokens holds the credentials returned by an Apple grant exchange.
type Tokens struct {
	AccessToken  string `json:"-"`
	IDToken      string `json:"-"`
	RefreshToken string `json:"-"`
	ExpiresIn    int64  `json:"expires_in"`
	TokenType    string `json:"token_type"`
}

func (Tokens) String() string     { return "Apple OAuth tokens" }
func (t Tokens) GoString() string { return t.String() }

// CreateClientSecret signs an ES256 application credential. A zero lifetime
// uses Apple's five-minute default.
func CreateClientSecret(teamID, clientID, keyID, privateKey string, lifetime time.Duration) (string, error) {
	if lifetime == 0 {
		lifetime = DefaultClientSecretLifetime
	}
	if teamID == "" || clientID == "" || keyID == "" || lifetime < time.Second || lifetime > MaxClientSecretLifetime || lifetime%time.Second != 0 {
		return "", oauthwire.ErrConfiguration
	}
	key, err := parseClientKey(privateKey)
	if err != nil {
		return "", err
	}
	return signClientSecret(key, teamID, clientID, keyID, time.Now(), lifetime)
}

func parseClientKey(privateKey string) (*ecdsa.PrivateKey, error) {
	key, err := jwt.ParseECPrivateKeyFromPEM([]byte(strings.ReplaceAll(privateKey, `\n`, "\n")))
	if err != nil || key == nil || key.Curve.Params().BitSize != 256 {
		return nil, oauthwire.ErrConfiguration
	}
	return key, nil
}

func signClientSecret(privateKey *ecdsa.PrivateKey, teamID, clientID, keyID string, now time.Time, lifetime time.Duration) (string, error) {
	token := jwt.NewWithClaims(jwt.SigningMethodES256, jwt.MapClaims{
		"iss": teamID, "sub": clientID, "aud": issuer,
		"iat": now.Unix(), "exp": now.Add(lifetime).Unix(),
	})
	token.Header["kid"] = keyID
	encoded, err := token.SignedString(privateKey)
	if err != nil {
		return "", oauthwire.ErrConfiguration
	}
	return encoded, nil
}

// ExchangeCode exchanges the authorization code and requires both user tokens.
func (p *Provider) ExchangeCode(ctx context.Context, code, redirectURI string) (Tokens, error) {
	if redirectURI == "" {
		redirectURI = p.redirectURI
	}
	if code == "" || len(code) > 4096 || !oauthwire.ValidEndpoint(redirectURI) {
		return Tokens{}, oauth.ErrRejected
	}
	return p.requestTokens(ctx, url.Values{"grant_type": {"authorization_code"}, "code": {code}, "redirect_uri": {redirectURI}}, true)
}

// RefreshAccessToken requests new tokens for a previously issued refresh token.
func (p *Provider) RefreshAccessToken(ctx context.Context, refreshToken string) (Tokens, error) {
	if refreshToken == "" || len(refreshToken) > 32<<10 {
		return Tokens{}, oauth.ErrRejected
	}
	return p.requestTokens(ctx, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refreshToken}}, false)
}

func (p *Provider) requestTokens(ctx context.Context, form url.Values, requireID bool) (Tokens, error) {
	secret, err := p.secret()
	if err != nil {
		return Tokens{}, err
	}
	form.Set("client_id", p.clientID)
	form.Set("client_secret", secret)
	response, err := p.http.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: p.tokenURL, Body: form.Encode(),
		Header: http.Header{"Accept": {"application/json"}, "Content-Type": {"application/x-www-form-urlencoded"}}})
	if ctx.Err() != nil {
		return Tokens{}, ctx.Err()
	}
	var result struct {
		AccessToken  string `json:"access_token"`
		IDToken      string `json:"id_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int64  `json:"expires_in"`
		TokenType    string `json:"token_type"`
		Error        string `json:"error"`
	}
	if json.Unmarshal(response.Body, &result) != nil {
		return Tokens{}, oauthwire.ErrUpstream
	}
	if response.Status == http.StatusBadRequest && result.Error == "invalid_grant" {
		return Tokens{}, oauth.ErrRejected
	}
	if err != nil || response.Status < 200 || response.Status >= 300 || result.Error != "" || result.AccessToken == "" || (requireID && result.IDToken == "") {
		return Tokens{}, oauthwire.ErrUpstream
	}
	return Tokens{AccessToken: result.AccessToken, IDToken: result.IDToken, RefreshToken: result.RefreshToken,
		ExpiresIn: result.ExpiresIn, TokenType: result.TokenType}, nil
}
