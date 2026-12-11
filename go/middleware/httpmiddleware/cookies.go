package httpmiddleware

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"unicode/utf8"
)

const CookieParserCategory = "middleware:cookie-parser"
const CookieFactoryCategory = "middleware:cookie-parser:factory"

type CookieOptions struct {
	Secrets []string                     `json:"-"`
	Decode  func(string) (string, error) `json:"-"`
}

func (CookieOptions) String() string     { return "HTTP cookie parser options" }
func (o CookieOptions) GoString() string { return o.String() }

type CookieValues struct {
	Unsigned map[string]any
	Signed   map[string]any
	Rejected map[string]bool
}

type cookieContextKey struct{}
type expressCookieKeyContext struct{}
type expressSigningKey struct{ value string }

func (expressSigningKey) String() string     { return "Express cookie signing key" }
func (k expressSigningKey) GoString() string { return k.String() }

func IncomingCookies(r *http.Request) CookieValues {
	if value, ok := r.Context().Value(cookieContextKey{}).(CookieValues); ok {
		return CookieValues{Unsigned: maps.Clone(value.Unsigned), Signed: maps.Clone(value.Signed), Rejected: maps.Clone(value.Rejected)}
	}
	return CookieValues{Unsigned: map[string]any{}, Signed: map[string]any{}, Rejected: map[string]bool{}}
}

func signature(value, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(value))
	return base64.RawStdEncoding.EncodeToString(mac.Sum(nil))
}

// SignCookie produces the cookie-signature wire format used by the TypeScript runtime.
// A signing secret must be supplied by the application.
func SignCookie(value, secret string) (string, error) {
	if len(secret) < 32 || strings.TrimSpace(secret) != secret {
		return "", errors.New("cookie parser: signing secret must be at least 32 bytes with no surrounding whitespace")
	}
	return "s:" + value + "." + signature(value, secret), nil
}

func unsignedCookie(value string, secrets []string) (string, bool) {
	last := strings.LastIndexByte(value, '.')
	if last < 2 || len(value)-last-1 != 43 {
		return "", false
	}
	data, provided := value[2:last], value[last+1:]
	valid := false
	for _, secret := range secrets {
		equal := hmac.Equal([]byte(provided), []byte(signature(data, secret)))
		valid = valid || equal
	}
	return data, valid
}

func jsonCookie(value string) any {
	if strings.HasPrefix(value, "j:") {
		var result any
		if json.Unmarshal([]byte(value[2:]), &result) == nil {
			return result
		}
	}
	return value
}

func NewCookieParser(options CookieOptions) (func(http.Handler) http.Handler, error) {
	return newCookieParser(options, false)
}

// NewExpressCookieParser applies cookie-parser's first-value precedence.
func NewExpressCookieParser(options CookieOptions) (func(http.Handler) http.Handler, error) {
	return newCookieParser(options, true)
}

func newCookieParser(options CookieOptions, express bool) (func(http.Handler) http.Handler, error) {
	secrets := slices.Clone(options.Secrets)
	if options.Secrets != nil && len(secrets) == 0 {
		return nil, errors.New("cookie parser: configured secrets cannot be empty")
	}
	for _, secret := range secrets {
		if secret == "" || !express && strings.TrimSpace(secret) == "" {
			return nil, errors.New("cookie parser: configured secrets cannot be empty")
		}
	}
	decode := options.Decode
	if decode == nil {
		decode = url.PathUnescape
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if _, exists := r.Context().Value(cookieContextKey{}).(CookieValues); exists {
				next.ServeHTTP(w, r)
				return
			}
			result := CookieValues{Unsigned: map[string]any{}, Signed: map[string]any{}, Rejected: map[string]bool{}}
			seen := make(map[string]bool)
			for name, raw := range cookiePairs(r.Header.Values("Cookie"), express) {
				if seen[name] {
					if !express {
						delete(result.Unsigned, name)
						delete(result.Signed, name)
						result.Rejected[name] = true
					}
					continue
				}
				seen[name] = true
				if len(raw) >= 2 && raw[0] == '"' && raw[len(raw)-1] == '"' {
					raw = raw[1 : len(raw)-1]
				}
				value, err := decode(raw)
				if err != nil || !utf8.ValidString(value) {
					value = raw
				}
				if len(secrets) > 0 && strings.HasPrefix(value, "s:") {
					if data, valid := unsignedCookie(value, secrets); valid {
						result.Signed[name] = truthyJSONCookie(data)
					} else {
						result.Signed[name] = false
						result.Rejected[name] = true
					}
				} else {
					result.Unsigned[name] = truthyJSONCookie(value)
				}
			}
			ctx := context.WithValue(r.Context(), cookieContextKey{}, result)
			if len(secrets) > 0 {
				ctx = context.WithValue(ctx, expressCookieKeyContext{}, expressSigningKey{value: secrets[0]})
			}
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}, nil
}

func cookiePairs(headers []string, allowEmpty bool) func(func(string, string) bool) {
	return func(yield func(string, string) bool) {
		for _, line := range headers {
			for pair := range strings.SplitSeq(line, ";") {
				name, raw, exists := strings.Cut(pair, "=")
				name = strings.Trim(name, " \t")
				if exists && (name != "" || allowEmpty) && !yield(name, strings.Trim(raw, " \t")) {
					return
				}
			}
		}
	}
}

// SignExpressCookie signs a response value with the active application cookie secret.
func SignExpressCookie(r *http.Request, value string) (string, error) {
	key, _ := r.Context().Value(expressCookieKeyContext{}).(expressSigningKey)
	return SignCookie(value, key.value)
}

func CookieParser(next http.Handler) http.Handler {
	parser, _ := NewCookieParser(CookieOptions{})
	return parser(next)
}

// ExpressCookieParser parses cookies using Express's default options.
func ExpressCookieParser(next http.Handler) http.Handler {
	parser, _ := NewExpressCookieParser(CookieOptions{})
	return parser(next)
}
