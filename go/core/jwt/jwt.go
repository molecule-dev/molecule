// Package jwt defines creation and verification of signed JSON Web Tokens.
package jwt

import (
	"context"
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// Category is the JWT provider bond category.
const Category = "jwt"

// ClaimsCategory identifies providers that accept application-defined JSON claims.
const ClaimsCategory = "jwt:claims"

// Claims holds device-bound identity and standard JWT times.
type Claims struct {
	ID            string `json:"id,omitempty"`
	UserID        string
	DeviceID      string
	OAuthServer   string `json:"oauthServer,omitempty"`
	OAuthID       string `json:"oauthId,omitempty"`
	IssuedAt      time.Time
	ExpiresAt     time.Time
	Authorization *AuthorizationClaims
}

// AuthorizationClaims carries optional application-signed roles and permissions.
type AuthorizationClaims struct {
	IsAdmin     bool     `json:"isAdmin,omitempty"`
	Role        string   `json:"role,omitempty"`
	Roles       []string `json:"roles,omitempty"`
	Permissions []string `json:"permissions,omitempty"`
}

func (c *AuthorizationClaims) AllowsAdministration(permission string) bool {
	return c != nil && (c.IsAdmin || c.Role == "admin" || slices.Contains(c.Roles, "admin") ||
		slices.Contains(c.Permissions, "admin") || permission != "" && slices.Contains(c.Permissions, permission))
}

// AuthorizationFromVerifiedPayload extracts application authorization after token verification.
func AuthorizationFromVerifiedPayload(payload Payload) *AuthorizationClaims {
	var authorization AuthorizationClaims
	authorization.IsAdmin, _ = payload["isAdmin"].(bool)
	authorization.Role, _ = payload["role"].(string)
	authorization.Roles = claimStrings(payload["roles"])
	authorization.Permissions = claimStrings(payload["permissions"])
	if authorization.IsAdmin || authorization.Role != "" || len(authorization.Roles) != 0 || len(authorization.Permissions) != 0 {
		return &authorization
	}
	return nil
}

func claimStrings(value any) []string {
	items, _ := value.([]any)
	var result []string
	for _, item := range items {
		if text, ok := item.(string); ok {
			result = append(result, text)
		}
	}
	return result
}

// Provider signs and validates Molecule device sessions.
type Provider interface {
	Sign(Claims) (string, error)
	Verify(token string, now time.Time) (Claims, error)
}

type ClaimsProvider interface {
	Sign(map[string]any) (string, error)
	Verify(string) (map[string]any, error)
}

// ClaimsProviderSource lets a session signer expose its underlying claims provider.
type ClaimsProviderSource interface {
	ClaimsProvider() ClaimsProvider
}

// Payload is a JSON object signed by a low-level JWT provider.
type Payload = map[string]any

type SignOptions struct {
	Algorithm Algorithm
	ExpiresIn time.Duration
	NotBefore *time.Duration
	Audience  []string
	Issuer    string
	Subject   string
	ID        string
	KeyID     string
	Header    map[string]any
}

type VerifyOptions struct {
	Algorithms     []Algorithm
	Audience       []string
	Issuer         []string
	Subject        string
	ClockTolerance time.Duration
	MaxAge         time.Duration
}

// DecodedToken is token data. Only VerifyToken returns an authenticated value.
type DecodedToken struct {
	Header    map[string]any `json:"header"`
	Payload   Payload        `json:"payload"`
	Signature string         `json:"signature"`
}

type TokenProvider interface {
	ClaimsProvider
	SignToken(context.Context, Payload, SignOptions) (string, error)
	VerifyToken(context.Context, string, VerifyOptions) (DecodedToken, error)
	DecodeUnverified(string) (DecodedToken, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	return bond.RequireSingleton[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, found := bond.GetSingleton[Provider](registry, Category)
	return found
}

func SetClaimsProvider(registry *bond.Registry, provider ClaimsProvider) error {
	return bond.Replace(registry, ClaimsCategory, provider)
}

func GetClaimsProvider(registry *bond.Registry) (ClaimsProvider, error) {
	return bond.RequireSingleton[ClaimsProvider](registry, ClaimsCategory)
}

func Sign(ctx context.Context, registry *bond.Registry, payload Payload, options SignOptions) (string, error) {
	provider, err := bond.RequireSingleton[TokenProvider](registry, ClaimsCategory)
	if err != nil {
		return "", err
	}
	return provider.SignToken(ctx, payload, options)
}

func Verify(ctx context.Context, registry *bond.Registry, token string, options VerifyOptions) (DecodedToken, error) {
	provider, err := bond.RequireSingleton[TokenProvider](registry, ClaimsCategory)
	if err != nil {
		return DecodedToken{}, err
	}
	return provider.VerifyToken(ctx, token, options)
}

func DecodeUnverified(registry *bond.Registry, token string) (DecodedToken, error) {
	provider, err := bond.RequireSingleton[TokenProvider](registry, ClaimsCategory)
	if err != nil {
		return DecodedToken{}, err
	}
	return provider.DecodeUnverified(token)
}
