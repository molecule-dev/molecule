package user

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/config"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/device"
)

const (
	DefaultAuthScheme = "Bearer"

	// SessionCookieMaxAge is the 7-day lifetime of browser session cookies.
	SessionCookieMaxAge = 7 * 24 * time.Hour

	// DefaultDeviceCacheTTL is the 10-second positive-only TTL for active-device lookups.
	DefaultDeviceCacheTTL = 10 * time.Second

	// DefaultRefreshAge is the 30-minute default threshold before transparent token refresh.
	DefaultRefreshAge = 30 * time.Minute

	// AuthPresenceCookieName is the non-httpOnly session presence hint cookie.
	AuthPresenceCookieName = "mol_auth"

	// Locals / policy keys matching the TypeScript authorization module.
	AuthSchemeLocalsKey         = "authScheme"
	AuthTokenLocalsKey          = "authToken"
	AllowCookieSessionLocalsKey = "allowCookieSession"
	AuthSessionSourceLocalsKey  = "authSessionSource"
)

var authSchemePattern = regexp.MustCompile("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")

func NormalizeAuthScheme(value string) (string, bool) {
	scheme := strings.TrimSpace(value)
	if scheme == "" {
		return DefaultAuthScheme, true
	}
	if len(scheme) > 64 || !authSchemePattern.MatchString(scheme) {
		return DefaultAuthScheme, false
	}
	return scheme, true
}

func AcceptsAuthScheme(configured, received string) bool {
	return strings.EqualFold(received, DefaultAuthScheme) || strings.EqualFold(received, "Token") ||
		configured != "" && strings.EqualFold(configured, received)
}

// GetConfiguredAuthScheme reads AUTH_SCHEME from the process environment and
// returns a validated RFC 7235 scheme name, falling back to DefaultAuthScheme.
func GetConfiguredAuthScheme() string {
	return GetConfiguredAuthSchemeFrom(nil)
}

// GetConfiguredAuthSchemeFrom reads AUTH_SCHEME from cfg (falling back to
// os.Getenv when cfg is nil) and validates it as an RFC 7235 token.
func GetConfiguredAuthSchemeFrom(cfg config.Provider) string {
	raw := readConfigValue(cfg, "AUTH_SCHEME")
	scheme, _ := NormalizeAuthScheme(raw)
	return scheme
}

// DefaultAllowCookieSession reports whether cookie sessions default to enabled
// for the given scheme: true for Bearer, false for custom schemes such as Token.
func DefaultAllowCookieSession(scheme string) bool {
	normalized, _ := NormalizeAuthScheme(scheme)
	return strings.EqualFold(normalized, DefaultAuthScheme)
}

// ParseAuthorizationHeader parses "<scheme> <token>" when scheme is accepted
// (Bearer, Token, or configuredScheme, case-insensitively).
func ParseAuthorizationHeader(header, configuredScheme string) (string, bool) {
	trimmed := strings.TrimSpace(header)
	if trimmed == "" {
		return "", false
	}
	space := strings.IndexByte(trimmed, ' ')
	if space <= 0 {
		return "", false
	}
	scheme := trimmed[:space]
	if !authSchemePattern.MatchString(scheme) {
		return "", false
	}
	token := strings.TrimSpace(trimmed[space+1:])
	if token == "" || !AcceptsAuthScheme(configuredScheme, scheme) {
		return "", false
	}
	return token, true
}

// AuthCookieOptions holds the shared base attributes for every auth cookie set and clear.
type AuthCookieOptions struct {
	Secure      bool
	SameSite    http.SameSite
	Partitioned bool
	Path        string
}

// Cookie builds an *http.Cookie combining these base attributes with per-cookie fields.
func (o AuthCookieOptions) Cookie(name, value string, httpOnly bool, maxAge int) *http.Cookie {
	path := o.Path
	if path == "" {
		path = "/"
	}
	return &http.Cookie{
		Name:        name,
		Value:       value,
		Path:        path,
		MaxAge:      maxAge,
		HttpOnly:    httpOnly,
		Secure:      o.Secure,
		SameSite:    o.SameSite,
		Partitioned: o.Partitioned,
	}
}

// AuthCookieName resolves the environment-appropriate cookie name ("__Host-<base>" in production).
func AuthCookieName(base string) string {
	return AuthCookieNameForEnv(os.Getenv("NODE_ENV"), base)
}

// GetAuthCookieName aliases AuthCookieName for parity with TS getAuthCookieName.
func GetAuthCookieName(base string) string { return AuthCookieName(base) }

// AuthCookieNameForEnv resolves the cookie name for an explicit NODE_ENV value.
func AuthCookieNameForEnv(nodeEnv, base string) string {
	if nodeEnv == "production" {
		return "__Host-" + base
	}
	return base
}

// AuthCookieOptionsFromEnv resolves base auth cookie options from NODE_ENV and MOL_CROSS_SITE_COOKIES.
func AuthCookieOptionsFromEnv() AuthCookieOptions {
	return AuthCookieOptionsForEnv(os.Getenv("NODE_ENV"), os.Getenv("MOL_CROSS_SITE_COOKIES"))
}

// GetAuthCookieOptions aliases AuthCookieOptionsFromEnv for parity with TS getAuthCookieOptions.
func GetAuthCookieOptions() AuthCookieOptions { return AuthCookieOptionsFromEnv() }

// AuthCookieOptionsForEnv resolves base auth cookie attributes for explicit env values:
//   - crossSiteCookies=="1" -> Secure, SameSite=None, Partitioned, Path=/
//   - nodeEnv=="production" -> Secure, SameSite=Lax, Path=/
//   - otherwise             -> not Secure, SameSite=Lax, Path=/
func AuthCookieOptionsForEnv(nodeEnv, crossSiteCookies string) AuthCookieOptions {
	if crossSiteCookies == "1" {
		return AuthCookieOptions{
			Secure:      true,
			SameSite:    http.SameSiteNoneMode,
			Partitioned: true,
			Path:        "/",
		}
	}
	if nodeEnv == "production" {
		return AuthCookieOptions{
			Secure:   true,
			SameSite: http.SameSiteLaxMode,
			Path:     "/",
		}
	}
	return AuthCookieOptions{
		Secure:   false,
		SameSite: http.SameSiteLaxMode,
		Path:     "/",
	}
}

// ReadAuthCookie reads an auth cookie from r using NODE_ENV.
// In production, only the "__Host-"-prefixed cookie is accepted (no plain-name fallback).
func ReadAuthCookie(r *http.Request, base string) (string, bool) {
	return ReadAuthCookieForEnv(r, os.Getenv("NODE_ENV"), base)
}

// ReadAuthCookieForEnv reads an auth cookie from r for an explicit NODE_ENV value.
func ReadAuthCookieForEnv(r *http.Request, nodeEnv, base string) (string, bool) {
	if r == nil {
		return "", false
	}
	name := AuthCookieNameForEnv(nodeEnv, base)
	if c, err := r.Cookie(name); err == nil && c.Value != "" {
		return c.Value, true
	}
	if nodeEnv == "production" {
		return "", false
	}
	if name != base {
		if c, err := r.Cookie(base); err == nil && c.Value != "" {
			return c.Value, true
		}
	}
	return "", false
}

// ClearAuthCookies deletes the Authorization response header and expires the session cookies
// using the same attributes SetAuth used to write them.
func ClearAuthCookies(w http.ResponseWriter, cfg config.Provider) {
	if w == nil {
		return
	}
	w.Header().Del("Authorization")
	nodeEnv := readConfigValue(cfg, "NODE_ENV")
	crossSite := readConfigValue(cfg, "MOL_CROSS_SITE_COOKIES")
	opts := AuthCookieOptionsForEnv(nodeEnv, crossSite)
	for _, base := range []string{"token", "sessionId"} {
		http.SetCookie(w, opts.Cookie(AuthCookieNameForEnv(nodeEnv, base), "", true, -1))
		if nodeEnv == "production" {
			http.SetCookie(w, &http.Cookie{Name: base, Path: "/", MaxAge: -1, HttpOnly: true})
		}
	}
	http.SetCookie(w, opts.Cookie(AuthPresenceCookieName, "", false, -1))
}

// AuthenticatedUser identifies the user and device without exposing a cookie's JWT.
type AuthenticatedUser struct {
	UserID   string
	DeviceID string
	Source   SessionSource
}

// SessionRefreshState describes a verified session eligible for reissue.
type SessionRefreshState struct {
	AuthenticatedUser
	IssuedAt  time.Time
	ExpiresAt time.Time
}

type SessionSource string

const (
	SessionHeader SessionSource = "header"
	SessionCookie SessionSource = "cookie"
)

// AuthSession is the verified session attached to a request context by VerifyMiddleware.
type AuthSession struct {
	AuthenticatedUser
	ID            string
	OAuthServer   string
	OAuthID       string
	IssuedAt      time.Time
	ExpiresAt     time.Time
	Authorization *jwt.AuthorizationClaims
}

// AuthPolicy records a mount's resolved Authorization scheme and cookie-session policy.
type AuthPolicy struct {
	Scheme             string
	AllowCookieSession bool
	Explicit           bool
}

type authSessionContextKey struct{}
type authTokenContextKey struct{}
type authPolicyContextKey struct{}

// SessionFromContext returns the verified AuthSession attached by VerifyMiddleware.
func SessionFromContext(ctx context.Context) (AuthSession, bool) {
	if ctx == nil {
		return AuthSession{}, false
	}
	session, ok := ctx.Value(authSessionContextKey{}).(AuthSession)
	return session, ok && session.UserID != "" && session.DeviceID != ""
}

// UserIDFromContext returns the verified user ID from ctx when authenticated.
func UserIDFromContext(ctx context.Context) (string, bool) {
	session, ok := SessionFromContext(ctx)
	if !ok {
		return "", false
	}
	return session.UserID, true
}

// AuthTokenFromContext returns the raw JWT ONLY when authenticated via the Authorization header.
// Cookie-resolved sessions never populate this value.
func AuthTokenFromContext(ctx context.Context) (string, bool) {
	if ctx == nil {
		return "", false
	}
	token, ok := ctx.Value(authTokenContextKey{}).(string)
	return token, ok && token != ""
}

// AuthPolicyFromContext returns the active mount's AuthPolicy if one was recorded.
func AuthPolicyFromContext(ctx context.Context) (AuthPolicy, bool) {
	if ctx == nil {
		return AuthPolicy{}, false
	}
	policy, ok := ctx.Value(authPolicyContextKey{}).(AuthPolicy)
	return policy, ok
}

// WithAuthPolicy attaches an explicit AuthPolicy to ctx.
func WithAuthPolicy(ctx context.Context, policy AuthPolicy) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, authPolicyContextKey{}, policy)
}

// DeviceChecker checks whether a session's device row still exists.
// *device.Service satisfies this interface.
type DeviceChecker interface {
	Exists(ctx context.Context, deviceID string) (bool, error)
}

// DeviceLastSeenUpdater updates a device's last-seen timestamp on token refresh.
// *device.Service satisfies this interface.
type DeviceLastSeenUpdater interface {
	UpdateLastSeen(ctx context.Context, deviceID string) error
}

// DeviceRevocationNotifier emits in-process device revocation events.
// *device.Service satisfies this interface.
type DeviceRevocationNotifier interface {
	OnRevoked(func(device.Revocation)) func()
}

// DeviceCache is a thread-safe, positive-only short-TTL cache for active-device
// revocation checks. Negative results are never cached, and in-process revocations
// evict entries immediately.
type DeviceCache struct {
	mu         sync.Mutex
	ttl        time.Duration
	clock      func() time.Time
	entries    map[string]time.Time
	subscribed map[any]func()
}

// NewDeviceCache constructs a positive-only device existence cache with the given TTL and clock.
func NewDeviceCache(ttl time.Duration, clock func() time.Time) *DeviceCache {
	if ttl <= 0 {
		ttl = DefaultDeviceCacheTTL
	}
	if clock == nil {
		clock = time.Now
	}
	return &DeviceCache{
		ttl:        ttl,
		clock:      clock,
		entries:    make(map[string]time.Time),
		subscribed: make(map[any]func()),
	}
}

func (c *DeviceCache) now() time.Time {
	if c != nil && c.clock != nil {
		return c.clock()
	}
	return time.Now()
}

func (c *DeviceCache) entryTTL() time.Duration {
	if c != nil && c.ttl > 0 {
		return c.ttl
	}
	return DefaultDeviceCacheTTL
}

// Invalidate drops a single device's cached active entry.
func (c *DeviceCache) Invalidate(deviceID string) {
	if c == nil || deviceID == "" {
		return
	}
	c.mu.Lock()
	delete(c.entries, deviceID)
	c.mu.Unlock()
}

// InvalidateAll drops all cached active entries (for bulk user revocations).
func (c *DeviceCache) InvalidateAll() {
	if c == nil {
		return
	}
	c.mu.Lock()
	clear(c.entries)
	c.mu.Unlock()
}

// Subscribe attaches this cache to notifier so in-process revocations evict
// entries immediately. Subscribing repeatedly to the same comparable notifier is a no-op.
func (c *DeviceCache) Subscribe(notifier DeviceRevocationNotifier) {
	if c == nil || notifier == nil {
		return
	}
	typ := reflect.TypeOf(notifier)
	comparableKey := typ != nil && typ.Comparable()
	if comparableKey {
		c.mu.Lock()
		if c.subscribed == nil {
			c.subscribed = make(map[any]func())
		}
		if _, already := c.subscribed[notifier]; already {
			c.mu.Unlock()
			return
		}
		c.subscribed[notifier] = nil
		c.mu.Unlock()
	}
	unsub := notifier.OnRevoked(func(ev device.Revocation) {
		if ev.DeviceID == "" {
			c.InvalidateAll()
		} else {
			c.Invalidate(ev.DeviceID)
		}
	})
	if comparableKey {
		c.mu.Lock()
		c.subscribed[notifier] = unsub
		c.mu.Unlock()
	}
}

// Close detaches all revocation subscriptions and clears cached entries.
func (c *DeviceCache) Close() {
	if c == nil {
		return
	}
	c.mu.Lock()
	unsubs := make([]func(), 0, len(c.subscribed))
	for _, fn := range c.subscribed {
		if fn != nil {
			unsubs = append(unsubs, fn)
		}
	}
	clear(c.subscribed)
	clear(c.entries)
	c.mu.Unlock()
	for _, fn := range unsubs {
		fn()
	}
}

// IsActive checks whether deviceID exists according to checker, caching positive
// results for TTL. A nil checker permits the session (no revocation store wired).
// Transient lookup errors fail open without caching so a DB blip does not sign everyone out.
func (c *DeviceCache) IsActive(ctx context.Context, checker DeviceChecker, deviceID string) bool {
	if checker == nil {
		return true
	}
	if deviceID == "" {
		return false
	}
	if notifier, ok := checker.(DeviceRevocationNotifier); ok {
		c.Subscribe(notifier)
	}
	now := c.now()
	ttl := c.entryTTL()
	if c != nil {
		c.mu.Lock()
		cachedAt, ok := c.entries[deviceID]
		c.mu.Unlock()
		if ok && now.Sub(cachedAt) < ttl {
			return true
		}
	}
	exists, err := checker.Exists(ctx, deviceID)
	if err != nil {
		return true
	}
	if c != nil {
		c.mu.Lock()
		if c.entries == nil {
			c.entries = make(map[string]time.Time)
		}
		if exists {
			c.entries[deviceID] = c.now()
		} else {
			delete(c.entries, deviceID)
		}
		c.mu.Unlock()
	}
	return exists
}

// SetAuthInput specifies the session identity and configuration for SetAuth.
type SetAuthInput struct {
	ID            string
	UserID        string
	DeviceID      string
	OAuthServer   string
	OAuthID       string
	Authorization *jwt.AuthorizationClaims
	Provider      jwt.Provider
	Clock         func() time.Time
	Lifetime      time.Duration
	Config        config.Provider
	Scheme        string
	AllowCookies  *bool
}

// SetAuth validates the session identity, signs a JWT via input.Provider, writes
// the Authorization response header, and sets session cookies (token, sessionId,
// mol_auth) unless disabled by the request's mount policy or scheme default.
func SetAuth(w http.ResponseWriter, r *http.Request, input SetAuthInput) (string, error) {
	if input.UserID == "" {
		return "", errors.New("user: authorization.set requires a non-empty userId")
	}
	if input.DeviceID == "" {
		return "", errors.New("user: authorization.set requires a non-empty deviceId")
	}
	if input.Provider == nil {
		return "", errors.New("user: authorization.set requires a JWT provider")
	}
	sessionID := input.ID
	if sessionID == "" {
		sessionID = uuid.New()
	}
	clock := input.Clock
	if clock == nil {
		clock = time.Now
	}
	lifetime := input.Lifetime
	if lifetime <= 0 {
		lifetime = jwt.DefaultExpiration
	}
	now := clock().UTC()
	token, err := input.Provider.Sign(jwt.Claims{
		ID:            sessionID,
		UserID:        input.UserID,
		DeviceID:      input.DeviceID,
		OAuthServer:   input.OAuthServer,
		OAuthID:       input.OAuthID,
		IssuedAt:      now,
		ExpiresAt:     now.Add(lifetime),
		Authorization: input.Authorization,
	})
	if err != nil || token == "" {
		if err == nil {
			err = errors.New("user: JWT provider returned an empty token")
		}
		return "", err
	}

	var policy AuthPolicy
	var hasPolicy bool
	if r != nil {
		policy, hasPolicy = AuthPolicyFromContext(r.Context())
	}

	scheme := ""
	if input.Scheme != "" {
		scheme, _ = NormalizeAuthScheme(input.Scheme)
	} else if hasPolicy && policy.Scheme != "" {
		scheme, _ = NormalizeAuthScheme(policy.Scheme)
	} else {
		scheme = GetConfiguredAuthSchemeFrom(input.Config)
	}

	allowCookies := DefaultAllowCookieSession(scheme)
	if hasPolicy && policy.Explicit {
		allowCookies = policy.AllowCookieSession
	}
	if input.AllowCookies != nil {
		allowCookies = *input.AllowCookies
	}

	if w != nil {
		w.Header().Set("Authorization", scheme+" "+token)
		if allowCookies {
			nodeEnv := readConfigValue(input.Config, "NODE_ENV")
			crossSite := readConfigValue(input.Config, "MOL_CROSS_SITE_COOKIES")
			cookieOpts := AuthCookieOptionsForEnv(nodeEnv, crossSite)
			maxAge := int(SessionCookieMaxAge.Seconds())
			http.SetCookie(w, cookieOpts.Cookie(AuthCookieNameForEnv(nodeEnv, "token"), token, true, maxAge))
			http.SetCookie(w, cookieOpts.Cookie(AuthCookieNameForEnv(nodeEnv, "sessionId"), sessionID, true, maxAge))
			http.SetCookie(w, cookieOpts.Cookie(AuthPresenceCookieName, "1", false, maxAge))
		}
	}
	return token, nil
}

// VerifyMiddlewareOptions configures VerifyMiddleware.
type VerifyMiddlewareOptions struct {
	Provider             jwt.Provider
	Devices              DeviceChecker
	DeviceCache          *DeviceCache
	Clock                func() time.Time
	Config               config.Provider
	Scheme               string
	AllowCookieSession   *bool
	TrustedOrigins       []string
	RefreshAge           time.Duration
	SessionLifetime      time.Duration
	ShouldRefreshSession func(session AuthSession, r *http.Request) bool
}

// VerifyMiddleware verifies JWT credentials from the Authorization header or
// (when allowed) the auth cookie, enforces device revocation and cross-site
// cookie write protection, records the mount policy on the request context,
// transparently refreshes aging tokens, and never rejects unauthenticated requests
// itself (leaving 401 decisions to protected routes).
func VerifyMiddleware(opts VerifyMiddlewareOptions) func(http.Handler) http.Handler {
	clock := opts.Clock
	if clock == nil {
		clock = time.Now
	}
	cache := opts.DeviceCache
	if cache == nil && opts.Devices != nil {
		cache = NewDeviceCache(DefaultDeviceCacheTTL, clock)
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := r.Context()

			scheme := GetConfiguredAuthSchemeFrom(opts.Config)
			if opts.Scheme != "" {
				scheme, _ = NormalizeAuthScheme(opts.Scheme)
			}
			allowCookieSession := DefaultAllowCookieSession(scheme)
			if opts.AllowCookieSession != nil {
				allowCookieSession = *opts.AllowCookieSession
			}

			// Record this mount's policy before any early return so SetAuth sees it.
			ctx = WithAuthPolicy(ctx, AuthPolicy{
				Scheme:             scheme,
				AllowCookieSession: allowCookieSession,
				Explicit:           true,
			})

			// Enforce stricter header-only mount policy before attempting header verification:
			// a cookie session inherited from an earlier mount must not survive if this mount
			// disables cookies (even when the incoming header is absent, invalid, or revoked).
			if !allowCookieSession {
				if inherited, ok := SessionFromContext(ctx); ok && inherited.Source == SessionCookie {
					ctx = context.WithValue(ctx, authSessionContextKey{}, AuthSession{})
					ctx = context.WithValue(ctx, authTokenContextKey{}, "")
				}
			}

			nodeEnv := readConfigValue(opts.Config, "NODE_ENV")

			var headerToken string
			var hasHeader bool
			authValues := r.Header.Values("Authorization")
			if len(authValues) == 1 {
				headerToken, hasHeader = ParseAuthorizationHeader(authValues[0], scheme)
			}

			var token string
			var source SessionSource
			if hasHeader {
				token = headerToken
				source = SessionHeader
			} else if len(authValues) == 0 || (len(authValues) == 1 && !hasHeader) {
				if allowCookieSession {
					if cookieToken, ok := ReadAuthCookieForEnv(r, nodeEnv, "token"); ok && !isCrossSiteCookieWrite(r, opts.Config, opts.TrustedOrigins) {
						token = cookieToken
						source = SessionCookie
					}
				}
			}

			if token == "" || opts.Provider == nil {
				next.ServeHTTP(w, r.WithContext(ctx))
				return
			}

			now := clock().UTC()
			claims, err := opts.Provider.Verify(token, now)
			if err != nil || claims.UserID == "" || claims.DeviceID == "" {
				next.ServeHTTP(w, r.WithContext(ctx))
				return
			}

			if opts.Devices != nil && !cache.IsActive(ctx, opts.Devices, claims.DeviceID) {
				next.ServeHTTP(w, r.WithContext(ctx))
				return
			}

			session := AuthSession{
				AuthenticatedUser: AuthenticatedUser{
					UserID:   claims.UserID,
					DeviceID: claims.DeviceID,
					Source:   source,
				},
				ID:            claims.ID,
				OAuthServer:   claims.OAuthServer,
				OAuthID:       claims.OAuthID,
				IssuedAt:      claims.IssuedAt,
				ExpiresAt:     claims.ExpiresAt,
				Authorization: claims.Authorization,
			}
			ctx = context.WithValue(ctx, authSessionContextKey{}, session)
			if source == SessionHeader {
				ctx = context.WithValue(ctx, authTokenContextKey{}, headerToken)
			} else {
				ctx = context.WithValue(ctx, authTokenContextKey{}, "")
			}
			reqWithCtx := r.WithContext(ctx)

			// Best-effort transparent refresh when token exceeds refreshAge.
			refreshAge := resolveRefreshAge(opts.RefreshAge, opts.Config)
			if !claims.IssuedAt.IsZero() && now.Sub(claims.IssuedAt) > refreshAge && shouldRefreshSafe(opts.ShouldRefreshSession, session, reqWithCtx) {
				if updater, ok := opts.Devices.(DeviceLastSeenUpdater); ok {
					_ = updater.UpdateLastSeen(ctx, claims.DeviceID)
				}
				_, _ = SetAuth(w, reqWithCtx, SetAuthInput{
					ID:            claims.ID,
					UserID:        claims.UserID,
					DeviceID:      claims.DeviceID,
					OAuthServer:   claims.OAuthServer,
					OAuthID:       claims.OAuthID,
					Authorization: claims.Authorization,
					Provider:      opts.Provider,
					Clock:         clock,
					Lifetime:      opts.SessionLifetime,
					Config:        opts.Config,
					Scheme:        scheme,
					AllowCookies:  &allowCookieSession,
				})
			}

			next.ServeHTTP(w, reqWithCtx)
		})
	}
}

func shouldRefreshSafe(fn func(AuthSession, *http.Request) bool, session AuthSession, r *http.Request) (allowed bool) {
	if fn == nil {
		return true
	}
	defer func() {
		if recover() != nil {
			allowed = false
		}
	}()
	return fn(session, r)
}

func resolveRefreshAge(explicit time.Duration, cfg config.Provider) time.Duration {
	if explicit > 0 {
		return explicit
	}
	raw := strings.TrimSpace(readConfigValue(cfg, "JWT_REFRESH_TIME"))
	if raw != "" {
		if ms, err := strconv.ParseInt(raw, 10, 64); err == nil && ms > 0 {
			return time.Duration(ms) * time.Millisecond
		}
	}
	return DefaultRefreshAge
}

func readConfigValue(cfg config.Provider, key string) string {
	if cfg != nil {
		if value, ok := cfg.Lookup(key); ok {
			return value
		}
		return ""
	}
	return os.Getenv(key)
}

func normalizeOrigin(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return ""
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	return scheme + "://" + strings.ToLower(parsed.Host)
}

func isCrossSiteCookieWrite(r *http.Request, cfg config.Provider, trustedOrigins []string) bool {
	if r == nil {
		return false
	}
	switch strings.ToUpper(r.Method) {
	case "", http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	}
	site := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	if site == "" || site == "same-origin" || site == "none" {
		return false
	}
	origin := normalizeOrigin(r.Header.Get("Origin"))
	if origin != "" {
		for _, envKey := range []string{"APP_ORIGIN", "SITE_ORIGIN"} {
			for entry := range strings.SplitSeq(readConfigValue(cfg, envKey), ",") {
				if normalizeOrigin(entry) == origin {
					return false
				}
			}
		}
		for _, entry := range trustedOrigins {
			if normalizeOrigin(entry) == origin {
				return false
			}
		}
	}
	return true
}
