// Package secrettoken implements opaque credentials over an injected repository.
package secrettoken

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// Token is persisted credential metadata. The digest is storage-only.
type Token struct {
	ID, OwnerID, Name, Digest, Masked string
	Scopes                            []string
	CreatedAt                         time.Time
	LastUsedAt, ExpiresAt, RevokedAt  *time.Time
	LastUsedIP                        string
	Version                           int
}

// Repository persists a credential family in its own namespace.
type Repository interface {
	Insert(context.Context, Token) (Token, error)
	ByDigest(context.Context, string) (Token, bool, error)
	List(context.Context, string) ([]Token, error)
	Revoke(context.Context, string, string, time.Time) (bool, error)
	Rotate(context.Context, string, string, Token) (Token, bool, error)
	RecordUse(context.Context, string, string, time.Time) error
}

// Service issues, rotates, and checks credentials while persisting only digests.
type Service struct {
	repo   Repository
	clock  func() time.Time
	prefix string
}

// New assembles one credential family.
func New(repo Repository, prefix string, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{repo: repo, prefix: prefix, clock: clock}
}

// Issue persists a new credential and returns its plaintext exactly once.
func (s *Service) Issue(ctx context.Context, owner, name string, scopes []string, expires *time.Time) (Token, string, error) {
	if owner == "" || len(name) > 255 || !validScopes(scopes) {
		return Token{}, "", errors.New("secret token: invalid owner, name or scopes")
	}
	now := s.clock().UTC()
	if expires != nil && !expires.After(now) {
		return Token{}, "", errors.New("secret token: expiry is in the past")
	}
	token, plaintext := s.issue(now)
	token.OwnerID, token.Name, token.ExpiresAt = owner, name, expires
	token.Scopes = append([]string{}, scopes...)
	stored, err := s.repo.Insert(ctx, token)
	if err != nil {
		return Token{}, "", err
	}
	return stored, plaintext, nil
}

// Verify returns only active credentials matching the constant-time digest check.
func (s *Service) Verify(ctx context.Context, plaintext string) (Token, bool, error) {
	data, ok := strings.CutPrefix(plaintext, s.prefix)
	if !ok || len(data) != 43 {
		return Token{}, false, nil
	}
	if _, err := base64.RawURLEncoding.DecodeString(data); err != nil {
		return Token{}, false, nil
	}
	hash := digest(plaintext)
	token, found, err := s.repo.ByDigest(ctx, hash)
	if err != nil || !found {
		return Token{}, false, err
	}
	if token.Version != 1 || token.RevokedAt != nil || token.ExpiresAt != nil && !token.ExpiresAt.After(s.clock()) ||
		subtle.ConstantTimeCompare([]byte(hash), []byte(token.Digest)) != 1 {
		return Token{}, false, nil
	}
	return token, true, nil
}

// Revoke deactivates the owned credential when active.
func (s *Service) Revoke(ctx context.Context, owner, id string) (bool, error) {
	return s.repo.Revoke(ctx, owner, id, s.clock().UTC())
}

// Rotate creates a replacement and revokes its predecessor in one transaction.
func (s *Service) Rotate(ctx context.Context, owner, id string) (Token, string, bool, error) {
	token, plaintext := s.issue(s.clock().UTC())
	result, found, err := s.repo.Rotate(ctx, owner, id, token)
	if err != nil || !found {
		return Token{}, "", false, err
	}
	return result, plaintext, true, nil
}

// List returns the owner's active credential metadata.
func (s *Service) List(ctx context.Context, owner string) ([]Token, error) {
	return s.repo.List(ctx, owner)
}

// RecordUse updates successful credential usage statistics.
func (s *Service) RecordUse(ctx context.Context, id, ip string) error {
	return s.repo.RecordUse(ctx, id, ip, s.clock().UTC())
}

func (s *Service) issue(now time.Time) (Token, string) {
	random := [32]byte{}
	rand.Read(random[:])
	plaintext := s.prefix + base64.RawURLEncoding.EncodeToString(random[:])
	return Token{ID: uuid.New(), Digest: digest(plaintext), Masked: s.prefix + "…" + plaintext[len(plaintext)-4:],
		CreatedAt: now, Version: 1}, plaintext
}

func digest(value string) string {
	hash := sha256.Sum256([]byte(value))
	return hex.EncodeToString(hash[:])
}

func validScopes(scopes []string) bool {
	if len(scopes) > 64 {
		return false
	}
	for _, scope := range scopes {
		if scope == "" || len(scope) > 128 || strings.TrimSpace(scope) != scope {
			return false
		}
	}
	return true
}
