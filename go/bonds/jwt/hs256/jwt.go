// Package hs256 implements signed Molecule session tokens using JWT HS256.
package hs256

import (
	"errors"
	"strings"
	"time"

	library "github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/bonds/jwt/jsonwebtoken"
	"github.com/molecule-dev/molecule/go/core/jwt"
)

// Provider signs and validates tokens with a dedicated HMAC key.
type Provider struct {
	key    []byte
	claims jwt.ClaimsProvider
}

var _ jwt.Provider = (*Provider)(nil)
var _ jwt.ClaimsProviderSource = (*Provider)(nil)

// New checks the key and returns a JWT provider.
func New(secret string) (*Provider, error) {
	if len(secret) < 32 || strings.TrimSpace(secret) != secret {
		return nil, errors.New("jwt: secret must be at least 32 bytes with no surrounding whitespace")
	}
	key := []byte(secret)
	claims, err := jsonwebtoken.New(jsonwebtoken.Config{Algorithm: jwt.HS256, SigningKey: key})
	if err != nil {
		return nil, err
	}
	return &Provider{key: key, claims: claims}, nil
}

func (Provider) String() string                        { return "HS256 session provider" }
func (p Provider) GoString() string                    { return p.String() }
func (p *Provider) ClaimsProvider() jwt.ClaimsProvider { return p.claims }

type wireClaims struct {
	SessionID   string `json:"id,omitempty"`
	UserID      string `json:"userId"`
	DeviceID    string `json:"deviceId"`
	OAuthServer string `json:"oauthServer,omitempty"`
	OAuthID     string `json:"oauthId,omitempty"`
	*jwt.AuthorizationClaims
	library.RegisteredClaims
}

// Sign signs a bounded-lifetime token identifying a user and device.
func (p *Provider) Sign(claims jwt.Claims) (string, error) {
	if claims.UserID == "" || claims.DeviceID == "" || claims.IssuedAt.IsZero() || !claims.ExpiresAt.After(claims.IssuedAt) {
		return "", errors.New("jwt: complete device-bound claims and a valid lifespan are required")
	}
	wire := wireClaims{
		SessionID:           claims.ID,
		UserID:              claims.UserID,
		DeviceID:            claims.DeviceID,
		OAuthServer:         claims.OAuthServer,
		OAuthID:             claims.OAuthID,
		AuthorizationClaims: claims.Authorization,
		RegisteredClaims: library.RegisteredClaims{
			IssuedAt: library.NewNumericDate(claims.IssuedAt), ExpiresAt: library.NewNumericDate(claims.ExpiresAt),
		},
	}
	signed, err := library.NewWithClaims(library.SigningMethodHS256, wire).SignedString(p.key)
	if err != nil {
		return "", err
	}
	if len(signed) > 4096 {
		return "", errors.New("jwt: session token exceeds the size limit")
	}
	return signed, nil
}

// Verify rejects malformed, expired, wrong-algorithm and incorrectly signed credentials.
func (p *Provider) Verify(token string, now time.Time) (jwt.Claims, error) {
	if token == "" || len(token) > 4096 {
		return jwt.Claims{}, errors.New("jwt: invalid token")
	}
	wire := library.MapClaims{}
	parsed, err := library.ParseWithClaims(token, wire, func(_ *library.Token) (any, error) {
		return p.key, nil
	}, library.WithValidMethods([]string{"HS256"}), library.WithExpirationRequired(), library.WithIssuedAt(), library.WithJSONNumber(),
		library.WithTimeFunc(func() time.Time { return now }))
	if err != nil || !parsed.Valid {
		return jwt.Claims{}, errors.New("jwt: invalid token")
	}
	id, _ := wire["id"].(string)
	userID, _ := wire["userId"].(string)
	deviceID, _ := wire["deviceId"].(string)
	oauthServer, _ := wire["oauthServer"].(string)
	oauthID, _ := wire["oauthId"].(string)
	issued, issuedErr := wire.GetIssuedAt()
	expires, expiresErr := wire.GetExpirationTime()
	if userID == "" || deviceID == "" || issuedErr != nil || expiresErr != nil || issued == nil || expires == nil {
		return jwt.Claims{}, errors.New("jwt: invalid token")
	}
	return jwt.Claims{
		ID:            id,
		UserID:        userID,
		DeviceID:      deviceID,
		OAuthServer:   oauthServer,
		OAuthID:       oauthID,
		IssuedAt:      issued.Time,
		ExpiresAt:     expires.Time,
		Authorization: jwt.AuthorizationFromVerifiedPayload(wire),
	}, nil
}
