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
)

const CookieParserCategory = "middleware:cookie-parser"
const CookieFactoryCategory = "middleware:cookie-parser:factory"

type CookieOptions struct {
	Secrets []string
	Decode  func(string) (string, error)
}

type CookieValues struct {
	Unsigned map[string]any
	Signed   map[string]any
	Rejected map[string]bool
}

type cookieContextKey struct{}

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
	secrets := slices.Clone(options.Secrets)
	for _, secret := range secrets {
		if strings.TrimSpace(secret) == "" {
			return nil, errors.New("cookie parser: configured secrets cannot be empty")
		}
	}
	decode := options.Decode
	if decode == nil {
		decode = url.PathUnescape
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			result := CookieValues{Unsigned: map[string]any{}, Signed: map[string]any{}, Rejected: map[string]bool{}}
			seen := make(map[string]bool)
			for _, cookie := range r.Cookies() {
				if seen[cookie.Name] {
					delete(result.Unsigned, cookie.Name)
					delete(result.Signed, cookie.Name)
					result.Rejected[cookie.Name] = true
					continue
				}
				seen[cookie.Name] = true
				value, err := decode(cookie.Value)
				if err != nil {
					value = cookie.Value
				}
				if len(secrets) > 0 && strings.HasPrefix(value, "s:") {
					data, valid := unsignedCookie(value, secrets)
					if valid {
						result.Signed[cookie.Name] = jsonCookie(data)
					} else {
						result.Rejected[cookie.Name] = true
					}
				} else {
					result.Unsigned[cookie.Name] = jsonCookie(value)
				}
			}
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), cookieContextKey{}, result)))
		})
	}, nil
}

func CookieParser(next http.Handler) http.Handler {
	parser, _ := NewCookieParser(CookieOptions{})
	return parser(next)
}
