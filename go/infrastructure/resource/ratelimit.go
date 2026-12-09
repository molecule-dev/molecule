package resource

import (
	"errors"
	"net/http"
	"strings"
	"sync"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

// RateLimitRoute consumes one admission from the app's optional rate-limit
// bond. It uses an authenticated actor when available and the direct peer
// otherwise. Configure a dedicated security middleware for mandatory limits.
func RateLimitRoute(registry *bond.Registry, scope string, actor func(*http.Request) string, log logger.Logger) (func(http.Handler) http.Handler, error) {
	if !resourcewire.ReferenceSegment(scope) || strings.ContainsAny(scope, "\r\n\x00") {
		return nil, errors.New("resource: invalid rate-limit scope")
	}
	for part := range strings.SplitSeq(scope, ":") {
		if part == "" || strings.TrimSpace(part) != part {
			return nil, errors.New("resource: invalid rate-limit scope")
		}
	}
	var missing sync.Once
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			provider, err := ratelimit.GetProvider(registry)
			if err != nil {
				if log != nil {
					missing.Do(func() {
						log.Log(r.Context(), logger.Warn, "rate-limit provider is unavailable for resource route", logger.Field{Key: "scope", Value: scope})
					})
				}
				next.ServeHTTP(w, r)
				return
			}
			kind, principal := "ip", ratelimit.Peer(r)
			if actor != nil {
				if id := actor(r); id != "" {
					kind, principal = "actor", id
				}
			}
			// Keep the final component delimiter-free. A principal that contains
			// a colon cannot impersonate a longer route scope.
			key := kind + ":" + principalEscaper.Replace(principal)
			result, err := provider.Consume(r.Context(), "resource:"+scope+":"+key, 1, ratelimit.Override{})
			if err != nil {
				if log != nil {
					log.Log(r.Context(), logger.Error, "rate limit could not be checked for resource route", logger.Field{Key: "scope", Value: scope})
				}
				next.ServeHTTP(w, r)
				return
			}
			if ratelimit.SetHeaders(w.Header(), result) {
				next.ServeHTTP(w, r)
				return
			}
			httpmiddleware.WriteError(w, http.StatusTooManyRequests, "rateLimit.error.tooManyRequests", "Too many requests. Please try again later.")
		})
	}, nil
}

var principalEscaper = strings.NewReplacer("%", "%25", ":", "%3A")
