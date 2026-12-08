// Package jsonwebtoken signs and validates application-scoped JSON Web Tokens.
package jsonwebtoken

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	native "github.com/golang-jwt/jwt/v5"
	"github.com/molecule-dev/molecule/go/core/jwt"
)

const maxTokenBytes = 64 << 10

var (
	ErrKey       = errors.New("jsonwebtoken: valid signing or verification key is required")
	ErrAlgorithm = errors.New("jsonwebtoken: unsupported or conflicting signing algorithm")
	ErrOptions   = errors.New("jsonwebtoken: invalid or conflicting token options")
	ErrClaims    = errors.New("jsonwebtoken: invalid JSON claims")
	ErrToken     = errors.New("jsonwebtoken: token validation failed")
)

type Config struct {
	Algorithm       jwt.Algorithm
	SigningKey      []byte
	VerificationKey []byte
	Expiration      time.Duration
	Clock           func() time.Time
}

func (Config) String() string       { return "JSON Web Token configuration" }
func (cfg Config) GoString() string { return cfg.String() }

type Provider struct {
	method       native.SigningMethod
	signing      any
	verification any
	expiration   time.Duration
	clock        func() time.Time
}

func (Provider) String() string     { return "JSON Web Token provider" }
func (p Provider) GoString() string { return p.String() }

var _ jwt.TokenProvider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Algorithm == "" {
		config.Algorithm = jwt.RS256
	}
	if !config.Algorithm.Valid() {
		return nil, ErrAlgorithm
	}
	if config.Expiration < 0 {
		return nil, ErrOptions
	}
	if config.Expiration == 0 {
		config.Expiration = jwt.DefaultExpiration
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	method := native.GetSigningMethod(string(config.Algorithm))
	signing, verification, err := parseKeys(method, config.SigningKey, config.VerificationKey)
	if err != nil {
		return nil, err
	}
	return &Provider{method: method, signing: signing, verification: verification, expiration: config.Expiration, clock: config.Clock}, nil
}

func (p *Provider) Sign(payload jwt.Payload) (string, error) {
	return p.SignToken(context.Background(), payload, jwt.SignOptions{})
}

func (p *Provider) Verify(token string) (map[string]any, error) {
	decoded, err := p.VerifyToken(context.Background(), token, jwt.VerifyOptions{})
	return decoded.Payload, err
}

func (p *Provider) SignToken(ctx context.Context, payload jwt.Payload, options jwt.SignOptions) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if p == nil || p.signing == nil {
		return "", ErrKey
	}
	if options.Algorithm != "" && string(options.Algorithm) != p.method.Alg() {
		return "", ErrAlgorithm
	}
	if options.ExpiresIn < 0 {
		return "", ErrOptions
	}
	claims := make(native.MapClaims, len(payload)+7)
	maps.Copy(claims, payload)
	for _, name := range []string{"iat", "exp", "nbf"} {
		switch value := claims[name].(type) {
		case int, int32, int64, uint, uint32, uint64, float32:
			claims[name] = json.Number(fmt.Sprint(value))
		}
	}
	now := p.clock()
	if _, found := claims["iat"]; !found {
		claims["iat"] = float64(now.Unix())
	}
	issuedAt, err := claims.GetIssuedAt()
	if err != nil || issuedAt == nil {
		return "", ErrClaims
	}
	if _, found := claims["exp"]; found {
		if options.ExpiresIn != 0 {
			return "", ErrOptions
		}
	} else {
		expires := options.ExpiresIn
		if expires == 0 {
			expires = p.expiration
		}
		claims["exp"] = float64(issuedAt.Time.Add(expires).Unix())
	}
	if options.NotBefore != nil && !setClaim(claims, "nbf", float64(issuedAt.Time.Add(*options.NotBefore).Unix())) {
		return "", ErrOptions
	}
	if len(options.Audience) > 0 {
		var audience any = slices.Clone(options.Audience)
		if len(options.Audience) == 1 {
			audience = options.Audience[0]
		}
		if !setClaim(claims, "aud", audience) {
			return "", ErrOptions
		}
	}
	for name, value := range map[string]string{"iss": options.Issuer, "sub": options.Subject, "jti": options.ID} {
		if value != "" && !setClaim(claims, name, value) {
			return "", ErrOptions
		}
	}
	if expiration, err := claims.GetExpirationTime(); err != nil || expiration == nil || !issuedAt.Time.Before(expiration.Time) {
		return "", ErrClaims
	}
	if _, err := claims.GetNotBefore(); err != nil {
		return "", ErrClaims
	}
	token := native.NewWithClaims(p.method, claims)
	for name, value := range options.Header {
		if name == "alg" || name == "kid" && options.KeyID != "" {
			return "", ErrOptions
		}
		token.Header[name] = value
	}
	if options.KeyID != "" {
		token.Header["kid"] = options.KeyID
	}
	signed, err := token.SignedString(p.signing)
	if err != nil || len(signed) > maxTokenBytes {
		return "", ErrClaims
	}
	return signed, nil
}

func setClaim(claims native.MapClaims, name string, value any) bool {
	if _, found := claims[name]; found {
		return false
	}
	claims[name] = value
	return true
}

func (p *Provider) VerifyToken(ctx context.Context, raw string, options jwt.VerifyOptions) (jwt.DecodedToken, error) {
	if err := ctx.Err(); err != nil {
		return jwt.DecodedToken{}, err
	}
	if p == nil || p.verification == nil {
		return jwt.DecodedToken{}, ErrKey
	}
	if len(raw) == 0 || len(raw) > maxTokenBytes {
		return jwt.DecodedToken{}, ErrToken
	}
	if options.ClockTolerance < 0 || options.MaxAge < 0 {
		return jwt.DecodedToken{}, ErrOptions
	}
	algorithm := jwt.Algorithm(p.method.Alg())
	if len(options.Algorithms) > 0 && !slices.Contains(options.Algorithms, algorithm) {
		return jwt.DecodedToken{}, ErrAlgorithm
	}
	now := p.clock()
	arguments := []native.ParserOption{native.WithValidMethods([]string{string(algorithm)}), native.WithTimeFunc(func() time.Time { return now }),
		native.WithLeeway(options.ClockTolerance), native.WithExpirationRequired(), native.WithIssuedAt(), native.WithJSONNumber(), native.WithStrictDecoding()}
	if len(options.Audience) > 0 {
		arguments = append(arguments, native.WithAudience(options.Audience...))
	}
	if options.Subject != "" {
		arguments = append(arguments, native.WithSubject(options.Subject))
	}
	claims := make(native.MapClaims)
	token, err := native.ParseWithClaims(raw, claims, func(*native.Token) (any, error) { return p.verification, nil }, arguments...)
	if err != nil || !token.Valid {
		return jwt.DecodedToken{}, ErrToken
	}
	if len(options.Issuer) > 0 {
		issuer, err := claims.GetIssuer()
		if err != nil || issuer == "" || !slices.Contains(options.Issuer, issuer) {
			return jwt.DecodedToken{}, ErrToken
		}
	}
	if options.MaxAge > 0 {
		issued, err := claims.GetIssuedAt()
		if err != nil || issued == nil || !now.Before(issued.Time.Add(options.MaxAge).Add(options.ClockTolerance)) {
			return jwt.DecodedToken{}, ErrToken
		}
	}
	return jwt.DecodedToken{Header: token.Header, Payload: claims, Signature: raw[strings.LastIndexByte(raw, '.')+1:]}, nil
}

func (*Provider) DecodeUnverified(raw string) (jwt.DecodedToken, error) {
	if len(raw) == 0 || len(raw) > maxTokenBytes {
		return jwt.DecodedToken{}, ErrToken
	}
	claims := make(native.MapClaims)
	token, parts, err := native.NewParser(native.WithJSONNumber()).ParseUnverified(raw, claims)
	if err != nil {
		return jwt.DecodedToken{}, ErrToken
	}
	return jwt.DecodedToken{Header: token.Header, Payload: claims, Signature: parts[2]}, nil
}
