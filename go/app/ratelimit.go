package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

const maxPeekAccountBodyBytes = 64 << 10

// AuthRateLimitPolicy configures the window and dual IP + account ceilings
// for one authentication endpoint scope. Zero values inherit the default.
type AuthRateLimitPolicy struct {
	Window time.Duration
	Max    int64 // Per-account ceiling when an account identifier resolves.
	IPMax  int64 // Per-IP ceiling applied to every request in this scope.
}

// AuthRateLimitConfig overrides per-scope windows and dual IP + account ceilings
// for built-in user authentication endpoints. Zero values preserve defaults.
type AuthRateLimitConfig struct {
	Window         time.Duration
	SignUp         AuthRateLimitPolicy
	Login          AuthRateLimitPolicy
	ForgotPassword AuthRateLimitPolicy
	ResetPassword  AuthRateLimitPolicy
	Password       AuthRateLimitPolicy
	TwoFactor      AuthRateLimitPolicy
	OAuthAuthorize AuthRateLimitPolicy
	OAuthLogin     AuthRateLimitPolicy
	Billing        AuthRateLimitPolicy
}

func validateRateLimitWindow(window time.Duration) error {
	if window == 0 {
		return nil
	}
	if window < time.Millisecond || window%time.Millisecond != 0 {
		return errors.New("app: auth rate-limit window must use positive whole milliseconds")
	}
	return nil
}

func (p AuthRateLimitPolicy) validate() error {
	if err := validateRateLimitWindow(p.Window); err != nil {
		return err
	}
	if p.Max < 0 || p.Max > ratelimit.MaxTokens || p.IPMax < 0 || p.IPMax > ratelimit.MaxTokens {
		return errors.New("app: auth rate-limit ceiling must be a nonnegative safe integer")
	}
	return nil
}

func (c AuthRateLimitConfig) validate() error {
	if err := validateRateLimitWindow(c.Window); err != nil {
		return err
	}
	for _, policy := range []AuthRateLimitPolicy{
		c.SignUp, c.Login, c.ForgotPassword, c.ResetPassword,
		c.Password, c.TwoFactor, c.OAuthAuthorize, c.OAuthLogin, c.Billing,
	} {
		if err := policy.validate(); err != nil {
			return err
		}
	}
	return nil
}

func (c AuthRateLimitConfig) policyFor(scope string) AuthRateLimitPolicy {
	switch scope {
	case "signup":
		return c.SignUp
	case "login":
		return c.Login
	case "forgot-password":
		return c.ForgotPassword
	case "reset-password":
		return c.ResetPassword
	case "password":
		return c.Password
	case "totp":
		return c.TwoFactor
	case "oauth-authorize":
		return c.OAuthAuthorize
	case "oauth-login":
		return c.OAuthLogin
	case "billing":
		return c.Billing
	default:
		return AuthRateLimitPolicy{}
	}
}

func writeRateLimitHeaders(w http.ResponseWriter, result ratelimit.Result) {
	w.Header().Set("RateLimit-Limit", strconv.FormatInt(result.Total, 10))
	w.Header().Set("RateLimit-Remaining", strconv.FormatInt(result.Remaining, 10))
	w.Header().Set("RateLimit-Reset", strconv.FormatInt((result.ResetAt.UnixMilli()+999)/1000, 10))
}

// writeResourceRateLimit writes the shared rate-limit headers and rejection envelope.
func writeResourceRateLimit(w http.ResponseWriter, result ratelimit.Result) bool {
	writeRateLimitHeaders(w, result)
	if !result.Allowed {
		w.Header().Set("Retry-After", strconv.FormatInt(max(1, result.RetryAfter), 10))
		httpmiddleware.WriteError(w, http.StatusTooManyRequests, "rateLimit.error.tooManyRequests", "Too many requests. Please try again later.")
	}
	return result.Allowed
}

type accountLimiter struct {
	provider ratelimit.Provider
	log      logger.Logger
	config   AuthRateLimitConfig
}

type rateLimitBucket struct {
	key string
	max int64
}

type accountKeyExtractor func(*http.Request) []string

func (l accountLimiter) resolve(scope string, defaultIPMax, defaultAccountMax int64) (time.Duration, int64, int64) {
	override := l.config.policyFor(scope)
	window := override.Window
	if window == 0 {
		window = l.config.Window
	}
	if window == 0 {
		window = time.Minute
	}
	ipMax := override.IPMax
	if ipMax == 0 {
		ipMax = defaultIPMax
	}
	acctMax := override.Max
	if acctMax == 0 {
		acctMax = defaultAccountMax
	}
	if override.IPMax == 0 && override.Max > ipMax {
		ipMax = override.Max
	}
	return window, ipMax, acctMax
}

func (l accountLimiter) wrap(scope string, limit int64, next http.HandlerFunc) http.HandlerFunc {
	return l.wrapAuth(scope, limit, limit, nil, next)
}

func (l accountLimiter) wrapAuth(scope string, defaultIPMax, defaultAccountMax int64, extract accountKeyExtractor, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		window, ipMax, acctMax := l.resolve(scope, defaultIPMax, defaultAccountMax)
		buckets := make([]rateLimitBucket, 0, 3)
		buckets = append(buckets, rateLimitBucket{key: scope + ":" + ratelimit.Peer(r), max: ipMax})
		if extract != nil && acctMax > 0 {
			for _, acct := range extract(r) {
				buckets = append(buckets, rateLimitBucket{key: scope + ":acct:" + acct, max: acctMax})
			}
		}
		if l.allowBuckets(w, r, scope, window, buckets) {
			next(w, r)
		}
	}
}

func (l accountLimiter) wrapSelf(scope string, defaultIPMax, defaultAccountMax int64, next authenticatedHandler) authenticatedHandler {
	return func(w http.ResponseWriter, r *http.Request, viewer identity) {
		window, ipMax, acctMax := l.resolve(scope, defaultIPMax, defaultAccountMax)
		buckets := []rateLimitBucket{{key: scope + ":" + ratelimit.Peer(r), max: ipMax}}
		if acctMax > 0 && viewer.UserID != "" {
			buckets = append(buckets, rateLimitBucket{key: scope + ":acct:" + strings.ToLower(viewer.UserID), max: acctMax})
		}
		if l.allowBuckets(w, r, scope, window, buckets) {
			next(w, r, viewer)
		}
	}
}

func (l accountLimiter) wrapEmailChange(next authenticatedHandler) authenticatedHandler {
	return func(w http.ResponseWriter, r *http.Request, viewer identity) {
		fields := peekJSONObject(r)
		if _, hasEmail := fields["email"]; hasEmail {
			window, ipMax, acctMax := l.resolve("password", 10, 10)
			buckets := []rateLimitBucket{{key: "password:" + ratelimit.Peer(r), max: ipMax}}
			if acctMax > 0 && viewer.UserID != "" {
				buckets = append(buckets, rateLimitBucket{key: "password:acct:" + strings.ToLower(viewer.UserID), max: acctMax})
			}
			if !l.allowBuckets(w, r, "password", window, buckets) {
				return
			}
		}
		next(w, r, viewer)
	}
}

func (l accountLimiter) allow(w http.ResponseWriter, r *http.Request, scope, subject string, limit int64) bool {
	if scope == "billing" {
		window, ipMax, acctMax := l.resolve("billing", limit, limit)
		buckets := []rateLimitBucket{{key: "billing:ip:" + ratelimit.Peer(r), max: ipMax}}
		if subject != "" {
			buckets = append(buckets, rateLimitBucket{key: "billing:" + subject, max: acctMax})
		}
		return l.allowBuckets(w, r, scope, window, buckets)
	}
	return l.allowBuckets(w, r, scope, time.Minute, []rateLimitBucket{{key: scope + ":" + subject, max: limit}})
}

func (l accountLimiter) allowBuckets(w http.ResponseWriter, r *http.Request, scope string, window time.Duration, buckets []rateLimitBucket) bool {
	if window == 0 {
		window = time.Minute
	}
	var (
		tightest *ratelimit.Result
		limited  *ratelimit.Result
		failed   bool
	)
	for _, b := range buckets {
		limit := b.max
		policy := ratelimit.Override{Window: window, Max: &limit}
		result, err := l.provider.Consume(r.Context(), b.key, 1, policy)
		if (err != nil || result.Degraded) && l.log != nil {
			l.log.Log(r.Context(), logger.Error, "account rate limiter degraded", logger.Field{Key: "scope", Value: scope})
		}
		if err != nil {
			failed = true
			continue
		}
		res := result
		if tightest == nil || res.Remaining < tightest.Remaining {
			tightest = &res
		}
		if !res.Allowed && (limited == nil || res.RetryAfter > limited.RetryAfter) {
			limited = &res
		}
	}
	if tightest != nil {
		writeRateLimitHeaders(w, *tightest)
	}
	if failed || limited != nil {
		retryAfter := max(1, int64(window/time.Second))
		if limited != nil && limited.RetryAfter > 0 {
			retryAfter = limited.RetryAfter
		}
		w.Header().Set("Retry-After", strconv.FormatInt(retryAfter, 10))
		httpmiddleware.WriteError(w, http.StatusTooManyRequests, "resource.error.rateLimited", "Too many requests.")
		return false
	}
	return true
}

type restoredBody struct {
	io.Reader
	io.Closer
}

func peekJSONObject(r *http.Request) map[string]any {
	if parsed, ok := httpmiddleware.ParsedBody(r).Value.(map[string]any); ok && len(parsed) > 0 {
		return parsed
	}
	if r.Body == nil || r.Body == http.NoBody {
		return nil
	}
	prefix, err := io.ReadAll(io.LimitReader(r.Body, maxPeekAccountBodyBytes+1))
	orig := r.Body
	r.Body = restoredBody{Reader: io.MultiReader(bytes.NewReader(prefix), orig), Closer: orig}
	if err != nil || len(prefix) == 0 || len(prefix) > maxPeekAccountBodyBytes {
		return nil
	}
	var fields map[string]any
	if json.Unmarshal(prefix, &fields) != nil {
		return nil
	}
	return fields
}

func extractLoginAccountKeys(r *http.Request) []string {
	fields := peekJSONObject(r)
	if len(fields) == 0 {
		return nil
	}
	var keys []string
	if raw, ok := fields["username"].(string); ok {
		if trimmed := strings.ToLower(strings.TrimSpace(raw)); trimmed != "" {
			keys = append(keys, trimmed)
		}
	}
	if raw, ok := fields["email"].(string); ok {
		if trimmed := strings.ToLower(strings.TrimSpace(raw)); trimmed != "" {
			if len(keys) == 0 || keys[0] != trimmed {
				keys = append(keys, trimmed)
			}
		}
	}
	return keys
}

func extractEmailAccountKeys(r *http.Request) []string {
	fields := peekJSONObject(r)
	if len(fields) == 0 {
		return nil
	}
	if raw, ok := fields["email"].(string); ok {
		if trimmed := strings.ToLower(strings.TrimSpace(raw)); trimmed != "" {
			return []string{trimmed}
		}
	}
	return nil
}
