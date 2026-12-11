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
	"regexp"
	"strings"
	"time"
	"unicode/utf16"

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
	return s.IssueWithPrefix(ctx, owner, name, scopes, expires, s.prefix)
}

// IssueWithPrefix issues a credential using a trusted application-specified display prefix.
func (s *Service) IssueWithPrefix(ctx context.Context, owner, name string, scopes []string, expires *time.Time, prefix string) (Token, string, error) {
	if owner == "" || len(name) > 255 || !validScopes(scopes) {
		return Token{}, "", errors.New("secret token: invalid owner, name or scopes")
	}
	now := s.clock().UTC()
	if expires != nil && !expires.After(now) {
		return Token{}, "", errors.New("secret token: expiry is in the past")
	}
	token, plaintext := issue(now, prefix)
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
	hash := HashPlaintext(plaintext)
	token, found, err := s.repo.ByDigest(ctx, hash)
	if err != nil || !found {
		return Token{}, false, err
	}
	if !ConstantTimeEqual(hash, token.Digest) || token.Version != 1 || token.RevokedAt != nil ||
		token.ExpiresAt != nil && !token.ExpiresAt.After(s.clock()) {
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
	token, plaintext := issue(s.clock().UTC(), s.prefix)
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

func issue(now time.Time, prefix string) (Token, string) {
	plaintext := GeneratePlaintext(prefix)
	return Token{ID: uuid.New(), Digest: HashPlaintext(plaintext), Masked: MaskWithPrefix(plaintext, prefix),
		CreatedAt: now, Version: 1}, plaintext
}

const (
	PlaintextBytes   = 32
	MaskedTailLength = 4
)

var inferredPrefix = regexp.MustCompile(`^[a-z]+(?:_[a-z]+)*_`)

func GeneratePlaintext(prefix string) string {
	var random [PlaintextBytes]byte
	rand.Read(random[:])
	return prefix + base64.RawURLEncoding.EncodeToString(random[:])
}

func HashPlaintext(value string) string {
	hash := sha256.Sum256([]byte(value))
	return hex.EncodeToString(hash[:])
}

func Mask(plaintext, defaultPrefix string) string {
	if suffixLength := base64.RawURLEncoding.EncodedLen(PlaintextBytes); len(plaintext) >= suffixLength {
		prefix, suffix := plaintext[:len(plaintext)-suffixLength], plaintext[len(plaintext)-suffixLength:]
		decoded, err := base64.RawURLEncoding.Strict().DecodeString(suffix)
		if err == nil && len(decoded) == PlaintextBytes {
			if prefix == "" || inferredPrefix.FindString(prefix) != prefix {
				prefix = defaultPrefix
			}
			return MaskWithPrefix(plaintext, prefix)
		}
	}
	prefix := inferredPrefix.FindString(plaintext)
	if prefix == "" {
		prefix = defaultPrefix
	}
	return MaskWithPrefix(plaintext, prefix)
}

func MaskWithPrefix(plaintext, prefix string) string {
	characters := utf16.Encode([]rune(plaintext))
	tail := characters[max(0, len(characters)-MaskedTailLength):]
	return prefix + "…" + string(utf16.Decode(tail))
}

func ConstantTimeEqual(a, b string) bool {
	length := max(len(a), len(b))
	left, right := make([]byte, length), make([]byte, length)
	copy(left, a)
	copy(right, b)
	return subtle.ConstantTimeCompare(left, right) == 1 && len(a) == len(b)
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
