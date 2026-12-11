// Package deviceauthtoken manages opaque, device-bound credentials.
package deviceauthtoken

import (
	"context"
	"encoding/json"
	"net"
	"time"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/secrettoken"
)

// Category is the device auth token service bond category.
const Category = "device-auth-token"

const (
	DefaultPrefix    = "dvt_"
	PlaintextBytes   = secrettoken.PlaintextBytes
	MaskedTailLength = secrettoken.MaskedTailLength
)

// GeneratePlaintextToken creates a new token with the supplied prefix.
func GeneratePlaintextToken(prefix string) string { return secrettoken.GeneratePlaintext(prefix) }

func HashPlaintextToken(plaintext string) string { return secrettoken.HashPlaintext(plaintext) }

func MaskPlaintextToken(plaintext string) string { return secrettoken.Mask(plaintext, DefaultPrefix) }

func MaskPlaintextTokenWithPrefix(plaintext, prefix string) string {
	return secrettoken.MaskWithPrefix(plaintext, prefix)
}

func ConstantTimeEqual(a, b string) bool { return secrettoken.ConstantTimeEqual(a, b) }

// Token is the public metadata of a device credential.
type Token struct {
	ID         string     `json:"id"`
	DeviceID   string     `json:"device_id"`
	Masked     string     `json:"masked"`
	Scopes     []string   `json:"scopes"`
	CreatedAt  time.Time  `json:"created_at"`
	LastUsedAt *time.Time `json:"last_used_at"`
	LastUsedIP string     `json:"last_used_ip,omitempty"`
	ExpiresAt  *time.Time `json:"expires_at"`
	RevokedAt  *time.Time `json:"revoked_at"`
	Version    int        `json:"version"`
}

func (value Token) MarshalJSON() ([]byte, error) {
	type fields Token
	var ip *string
	if value.LastUsedIP != "" {
		ip = &value.LastUsedIP
	}
	return json.Marshal(struct {
		fields
		CreatedAt  string  `json:"created_at"`
		LastUsedAt *string `json:"last_used_at"`
		LastUsedIP *string `json:"last_used_ip"`
		ExpiresAt  *string `json:"expires_at"`
		RevokedAt  *string `json:"revoked_at"`
	}{fields(value), resourcewire.Time(value.CreatedAt), resourcewire.OptionalTime(value.LastUsedAt),
		ip, resourcewire.OptionalTime(value.ExpiresAt), resourcewire.OptionalTime(value.RevokedAt)})
}

// Repository is the token storage contract for the device credential bond.
type Repository = secrettoken.Repository

// Record is the device token repository's storage representation.
type Record = secrettoken.Token

// Service issues device-bound credentials and normalizes public records.
type Service struct{ token *secrettoken.Service }

// New constructs a service from its injected storage.
func New(repository Repository, clock func() time.Time) *Service {
	return &Service{token: secrettoken.New(repository, DefaultPrefix, clock)}
}

// Issue creates a device credential and returns plaintext exactly once.
func (s *Service) Issue(ctx context.Context, device string, scopes []string, expires *time.Time) (Token, string, error) {
	value, token, err := s.token.Issue(ctx, device, "", scopes, expires)
	return public(value), token, err
}

// IssueWithPrefix creates a device credential with a trusted application-selected prefix.
func (s *Service) IssueWithPrefix(ctx context.Context, device string, scopes []string, expires *time.Time, prefix string) (Token, string, error) {
	value, token, err := s.token.IssueWithPrefix(ctx, device, "", scopes, expires, prefix)
	return public(value), token, err
}

// Verify returns the public data for a valid device credential.
func (s *Service) Verify(ctx context.Context, plaintext string) (Token, bool, error) {
	value, ok, err := s.token.Verify(ctx, plaintext)
	return public(value), ok, err
}

// Rotate exchanges an owned credential for a new one atomically.
func (s *Service) Rotate(ctx context.Context, device, id string) (Token, string, bool, error) {
	value, token, ok, err := s.token.Rotate(ctx, device, id)
	return public(value), token, ok, err
}

// Revoke disables a device's credential.
func (s *Service) Revoke(ctx context.Context, device, id string) (bool, error) {
	return s.token.Revoke(ctx, device, id)
}

// List returns current metadata for one device.
func (s *Service) List(ctx context.Context, device string) ([]Token, error) {
	items, err := s.token.List(ctx, device)
	if err != nil {
		return nil, err
	}
	result := make([]Token, len(items))
	for i, value := range items {
		result[i] = public(value)
	}
	return result, nil
}

// RecordUse stores the latest use of a verified device credential.
func (s *Service) RecordUse(ctx context.Context, id string, ip net.IP) error {
	address := ""
	if ip != nil {
		address = ip.String()
	}
	return s.token.RecordUse(ctx, id, address)
}

func public(value secrettoken.Token) Token {
	return Token{ID: value.ID, DeviceID: value.OwnerID, Masked: value.Masked, Scopes: value.Scopes,
		CreatedAt: value.CreatedAt, LastUsedAt: value.LastUsedAt, LastUsedIP: value.LastUsedIP,
		ExpiresAt: value.ExpiresAt, RevokedAt: value.RevokedAt, Version: value.Version}
}
