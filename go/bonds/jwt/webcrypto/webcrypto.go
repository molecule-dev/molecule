// Package webcrypto implements the JSON claims contract of the Web Crypto HS256 bond.
package webcrypto

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"strings"
	"time"
	"unicode/utf8"

	jose "github.com/golang-jwt/jwt/v5"
	"github.com/molecule-dev/molecule/go/core/jwt"
)

var ErrToken = errors.New("webcrypto jwt: invalid token")

const (
	defaultLifetime = 7 * 24 * 60 * 60
	maxSafeInteger  = 1<<53 - 1
	maxTokenBytes   = 16 << 10
)

type Config struct {
	Secret           string `json:"-"`
	ExpiresInSeconds *int64
	Clock            func() time.Time `json:"-"`
}

func (Config) String() string     { return "Web Crypto JWT configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	key      []byte
	lifetime int64
	clock    func() time.Time
}

var _ jwt.ClaimsProvider = (*Provider)(nil)

func (*Provider) String() string     { return "Web Crypto JWT provider" }
func (p *Provider) GoString() string { return p.String() }

func New(config Config) (*Provider, error) {
	if len(config.Secret) < 32 || !utf8.ValidString(config.Secret) {
		return nil, errors.New("webcrypto jwt: secret must be valid UTF-8 and contain at least 32 bytes")
	}
	lifetime := int64(defaultLifetime)
	if config.ExpiresInSeconds != nil {
		lifetime = *config.ExpiresInSeconds
	}
	if lifetime < 1 || lifetime > maxSafeInteger {
		return nil, errors.New("webcrypto jwt: expiry must be a positive safe integer in seconds")
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	return &Provider{key: []byte(config.Secret), lifetime: lifetime, clock: config.Clock}, nil
}

func (p *Provider) Sign(payload map[string]any) (string, error) {
	if p == nil || p.clock == nil {
		return "", ErrToken
	}
	issued := p.clock().Unix()
	if issued < 0 || issued > maxSafeInteger-p.lifetime {
		return "", errors.New("webcrypto jwt: expiry falls outside the supported timestamp range")
	}
	claims := make(jose.MapClaims, len(payload)+2)
	maps.Copy(claims, payload)
	claims["iat"], claims["exp"] = issued, issued+p.lifetime
	token, err := jose.NewWithClaims(jose.SigningMethodHS256, claims).SignedString(p.key)
	if err != nil || len(token) > maxTokenBytes {
		return "", ErrToken
	}
	return token, nil
}

func (p *Provider) Verify(token string) (map[string]any, error) {
	if p == nil || p.clock == nil || Decode(token) == nil {
		return nil, ErrToken
	}
	claims := jose.MapClaims{}
	parsed, err := jose.ParseWithClaims(token, claims, func(t *jose.Token) (any, error) {
		typ, _ := t.Header["typ"].(string)
		if strings.TrimPrefix(strings.ToLower(typ), "application/") != "jwt" {
			return nil, ErrToken
		}
		if _, critical := t.Header["crit"]; critical {
			return nil, ErrToken
		}
		if encoded, defined := t.Header["b64"]; defined && encoded != true {
			return nil, ErrToken
		}
		return p.key, nil
	}, jose.WithValidMethods([]string{"HS256"}), jose.WithExpirationRequired(), jose.WithIssuedAt(),
		jose.WithJSONNumber(), jose.WithStrictDecoding(), jose.WithTimeFunc(p.clock))
	if err != nil || !parsed.Valid {
		return nil, ErrToken
	}
	issuedAt, err := claims.GetIssuedAt()
	if err != nil || issuedAt == nil {
		return nil, ErrToken
	}
	return claims, nil
}

// Decode reads unverified claims through the configured provider's inspection API.
func (*Provider) Decode(token string) map[string]any { return Decode(token) }

// Decode reads unsigned claims for inspection. Only Verify authenticates a token.
func Decode(token string) map[string]any {
	if len(token) > maxTokenBytes {
		return nil
	}
	parts := strings.SplitN(token, ".", 4)
	if len(parts) != 3 || parts[1] == "" {
		return nil
	}
	body, err := base64.RawURLEncoding.Strict().DecodeString(parts[1])
	if err != nil {
		return nil
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	var claims map[string]any
	if err := decoder.Decode(&claims); err != nil {
		return nil
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return nil
	}
	return claims
}
