package httpmiddleware

import (
	"context"
	"crypto/hmac"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type HonoCookieKey struct{ value string }
type honoCookieKeyContext struct{}

func ImportHonoCookieKey(secret string) (HonoCookieKey, error) {
	if secret == "" {
		return HonoCookieKey{}, errors.New("cookie signing secrets must be nonempty")
	}
	return HonoCookieKey{value: secret}, nil
}

func VerifyHonoCookie(value, mac string, key HonoCookieKey) bool {
	return key.value != "" && len(mac) == 43 && hmac.Equal([]byte(mac), []byte(signature(value, key.value)))
}

// NewHonoCookieParser accepts ordinary cookies and the Express signing format.
func NewHonoCookieParser(options CookieOptions) (func(http.Handler) http.Handler, error) {
	secrets := slices.Clone(options.Secrets)
	if options.Secrets != nil && len(secrets) == 0 {
		return nil, errors.New("cookie signing secrets must be nonempty")
	}
	for _, secret := range secrets {
		if secret == "" {
			return nil, errors.New("cookie signing secrets must be nonempty")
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
			seen := map[string]bool{}
			for _, line := range r.Header.Values("Cookie") {
				for pair := range strings.SplitSeq(line, ";") {
					name, raw, ok := strings.Cut(pair, "=")
					name = strings.Trim(name, " \t")
					if !ok || seen[name] {
						continue
					}
					seen[name] = true
					raw = strings.Trim(raw, " \t")
					value, err := decode(raw)
					if err != nil && options.Decode != nil {
						writeHonoMiddlewareError(w, r)
						return
					}
					if err != nil || !utf8.ValidString(value) {
						value = raw
					}
					if len(secrets) > 0 && strings.HasPrefix(value, "s:") {
						if unsigned, valid := unsignedCookie(value, secrets); valid {
							result.Signed[name] = honoJSONCookie(unsigned)
						} else {
							result.Signed[name] = false
							result.Rejected[name] = true
						}
					} else {
						result.Unsigned[name] = honoJSONCookie(value)
					}
				}
			}
			ctx := context.WithValue(r.Context(), cookieContextKey{}, result)
			if len(secrets) > 0 {
				ctx = context.WithValue(ctx, honoCookieKeyContext{}, HonoCookieKey{value: secrets[0]})
			}
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}, nil
}

func HonoCookieParser(next http.Handler) http.Handler {
	parser, _ := NewHonoCookieParser(CookieOptions{})
	return parser(next)
}

func honoJSONCookie(value string) any {
	parsed := jsonCookie(value)
	switch typed := parsed.(type) {
	case nil:
		return value
	case bool:
		if !typed {
			return value
		}
	case float64:
		if typed == 0 {
			return value
		}
	case string:
		if typed == "" {
			return value
		}
	}
	return parsed
}

type HonoCookieOptions struct {
	Domain      string
	Path        *string
	Expires     time.Time
	MaxAge      *time.Duration
	HTTPOnly    bool
	Secure      bool
	Partitioned bool
	Priority    string
	SameSite    http.SameSite
	Signed      bool
	Encode      func(string) string
}

var (
	honoCookieName   = regexp.MustCompile(`^[\x21-\x3a\x3c\x3e-\x7e]+$`)
	honoCookieValue  = regexp.MustCompile(`^[\x21-\x3a\x3c-\x7e]*$`)
	honoCookieDomain = regexp.MustCompile(`(?i)^\.?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$`)
	honoCookiePath   = regexp.MustCompile(`^[\x20-\x3a\x3d-\x7e]*$`)
)

// SerializeHonoCookie produces an Express-compatible Set-Cookie value.
func SerializeHonoCookie(name, value string, options HonoCookieOptions, key HonoCookieKey, now time.Time) (string, error) {
	if !honoCookieName.MatchString(name) {
		return "", errors.New("invalid cookie name")
	}
	if options.Signed {
		if key.value == "" {
			return "", errors.New("signed cookies require a configured cookie signing secret")
		}
		value = "s:" + value + "." + signature(value, key.value)
	}
	if options.Encode != nil {
		value = options.Encode(value)
	} else {
		value = encodeCookieComponent(value)
	}
	if !honoCookieValue.MatchString(value) {
		return "", errors.New("invalid encoded cookie value")
	}
	path := "/"
	if options.Path != nil {
		path = *options.Path
	}
	if !honoCookiePath.MatchString(path) || options.Domain != "" && !honoCookieDomain.MatchString(options.Domain) {
		return "", errors.New("invalid cookie path or domain")
	}
	attributes := []string{name + "=" + value}
	expires := options.Expires
	if options.MaxAge != nil {
		age := *options.MaxAge
		seconds := int64(age / time.Second)
		if age < 0 && age%time.Second != 0 {
			seconds--
		}
		attributes = append(attributes, "Max-Age="+strconv.FormatInt(seconds, 10))
		expires = now.Add(age)
	}
	if options.Domain != "" {
		attributes = append(attributes, "Domain="+options.Domain)
	}
	if path != "" {
		attributes = append(attributes, "Path="+path)
	}
	if !expires.IsZero() {
		expires = expires.UTC()
		if expires.Year() < 1601 || expires.Year() > 9999 {
			return "", errors.New("invalid cookie expiration")
		}
		attributes = append(attributes, "Expires="+expires.Format(http.TimeFormat))
	}
	if options.HTTPOnly {
		attributes = append(attributes, "HttpOnly")
	}
	if options.Secure {
		attributes = append(attributes, "Secure")
	}
	if options.Partitioned {
		attributes = append(attributes, "Partitioned")
	}
	switch strings.ToLower(options.Priority) {
	case "":
	case "low":
		attributes = append(attributes, "Priority=Low")
	case "medium":
		attributes = append(attributes, "Priority=Medium")
	case "high":
		attributes = append(attributes, "Priority=High")
	default:
		return "", errors.New("invalid cookie priority")
	}
	switch options.SameSite {
	case 0, http.SameSiteDefaultMode:
	case http.SameSiteLaxMode:
		attributes = append(attributes, "SameSite=Lax")
	case http.SameSiteStrictMode:
		attributes = append(attributes, "SameSite=Strict")
	case http.SameSiteNoneMode:
		attributes = append(attributes, "SameSite=None")
	default:
		return "", errors.New("invalid cookie same-site policy")
	}
	return strings.Join(attributes, "; "), nil
}

func SetHonoCookie(w http.ResponseWriter, r *http.Request, name, value string, options HonoCookieOptions) error {
	key, _ := r.Context().Value(honoCookieKeyContext{}).(HonoCookieKey)
	encoded, err := SerializeHonoCookie(name, value, options, key, time.Now())
	if err != nil {
		return err
	}
	w.Header().Add("Set-Cookie", encoded)
	return nil
}

func encodeCookieComponent(value string) string {
	const hex = "0123456789ABCDEF"
	var encoded strings.Builder
	for i := range len(value) {
		ch := value[i]
		if ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || strings.IndexByte("-_.!~*'()", ch) >= 0 {
			encoded.WriteByte(ch)
		} else {
			encoded.WriteByte('%')
			encoded.WriteByte(hex[ch>>4])
			encoded.WriteByte(hex[ch&15])
		}
	}
	return encoded.String()
}
