// Package apikey manages user-owned API credentials.
package apikey

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/secrettoken"
)

// Category is the API key service bond category.
const Category = "api-key"

const (
	DefaultPrefix    = "sk_"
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

// Key is the public shape of an API-key record. Digests never leave storage.
type Key struct {
	ID         string     `json:"id"`
	UserID     string     `json:"user_id"`
	Name       string     `json:"name"`
	Masked     string     `json:"masked"`
	Scopes     []string   `json:"scopes"`
	CreatedAt  time.Time  `json:"created_at"`
	LastUsedAt *time.Time `json:"last_used_at"`
	ExpiresAt  *time.Time `json:"expires_at"`
	RevokedAt  *time.Time `json:"revoked_at"`
	Version    int        `json:"version"`
}

func (value Key) MarshalJSON() ([]byte, error) {
	type fields Key
	return json.Marshal(struct {
		fields
		CreatedAt  string  `json:"created_at"`
		LastUsedAt *string `json:"last_used_at"`
		ExpiresAt  *string `json:"expires_at"`
		RevokedAt  *string `json:"revoked_at"`
	}{fields(value), resourcewire.Time(value.CreatedAt), resourcewire.OptionalTime(value.LastUsedAt),
		resourcewire.OptionalTime(value.ExpiresAt), resourcewire.OptionalTime(value.RevokedAt)})
}

// Repository is the token storage contract for an API key bond.
type Repository = secrettoken.Repository

// Record is the API key repository's storage representation.
type Record = secrettoken.Token

// Service issues user-owned API keys and normalizes their public records.
type Service struct{ token *secrettoken.Service }

// New constructs a service from its injected storage.
func New(repository Repository, clock func() time.Time) *Service {
	return &Service{token: secrettoken.New(repository, DefaultPrefix, clock)}
}

// Issue creates a named API key and returns the plaintext exactly once.
func (s *Service) Issue(ctx context.Context, user, name string, scopes []string, expires *time.Time) (Key, string, error) {
	return s.IssueWithPrefix(ctx, user, name, scopes, expires, DefaultPrefix)
}

// IssueWithPrefix creates an API key with a trusted application-selected prefix.
func (s *Service) IssueWithPrefix(ctx context.Context, user, name string, scopes []string, expires *time.Time, prefix string) (Key, string, error) {
	if name == "" {
		return Key{}, "", errors.New("api key: a name is required")
	}
	value, token, err := s.token.IssueWithPrefix(ctx, user, name, scopes, expires, prefix)
	return key(value), token, err
}

// Verify returns the public key for a valid plaintext credential.
func (s *Service) Verify(ctx context.Context, plaintext string) (Key, bool, error) {
	value, ok, err := s.token.Verify(ctx, plaintext)
	return key(value), ok, err
}

// Rotate atomically replaces an owned key.
func (s *Service) Rotate(ctx context.Context, user, id string) (Key, string, bool, error) {
	value, token, ok, err := s.token.Rotate(ctx, user, id)
	return key(value), token, ok, err
}

// Revoke disables an owned key.
func (s *Service) Revoke(ctx context.Context, user, id string) (bool, error) {
	return s.token.Revoke(ctx, user, id)
}

// List returns public metadata for the active owned keys.
func (s *Service) List(ctx context.Context, user string) ([]Key, error) {
	rows, err := s.token.List(ctx, user)
	if err != nil {
		return nil, err
	}
	result := make([]Key, len(rows))
	for i, item := range rows {
		result[i] = key(item)
	}
	return result, nil
}

// RecordUse updates the usage timestamp for a verified key.
func (s *Service) RecordUse(ctx context.Context, id string) error {
	return s.token.RecordUse(ctx, id, "")
}

func key(value secrettoken.Token) Key {
	return Key{ID: value.ID, UserID: value.OwnerID, Name: value.Name, Masked: value.Masked,
		Scopes: value.Scopes, CreatedAt: value.CreatedAt, LastUsedAt: value.LastUsedAt,
		ExpiresAt: value.ExpiresAt, RevokedAt: value.RevokedAt, Version: value.Version}
}
