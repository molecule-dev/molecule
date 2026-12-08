// Package jwt defines creation and verification of signed JSON Web Tokens.
package jwt

import (
	"context"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// Category is the JWT provider bond category.
const Category = "jwt"

// ClaimsCategory identifies providers that accept application-defined JSON claims.
const ClaimsCategory = "jwt:claims"

// Claims holds device-bound identity and standard JWT times.
type Claims struct {
	UserID    string
	DeviceID  string
	IssuedAt  time.Time
	ExpiresAt time.Time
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
