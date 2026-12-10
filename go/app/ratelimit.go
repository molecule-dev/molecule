package app

import (
	"net/http"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

// writeResourceRateLimit writes the shared rate-limit headers and rejection envelope.
func writeResourceRateLimit(w http.ResponseWriter, result ratelimit.Result) bool {
	w.Header().Set("RateLimit-Limit", strconv.FormatInt(result.Total, 10))
	w.Header().Set("RateLimit-Remaining", strconv.FormatInt(result.Remaining, 10))
	w.Header().Set("RateLimit-Reset", strconv.FormatInt((result.ResetAt.UnixMilli()+999)/1000, 10))
	if !result.Allowed {
		w.Header().Set("Retry-After", strconv.FormatInt(max(1, result.RetryAfter), 10))
		httpmiddleware.WriteError(w, http.StatusTooManyRequests, "rateLimit.error.tooManyRequests", "Too many requests. Please try again later.")
	}
	return result.Allowed
}

type accountLimiter struct {
	provider ratelimit.Provider
	log      logger.Logger
}

func (l accountLimiter) wrap(scope string, limit int64, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if l.allow(w, r, scope, ratelimit.Peer(r), limit) {
			next(w, r)
		}
	}
}

func (l accountLimiter) allow(w http.ResponseWriter, r *http.Request, scope, subject string, limit int64) bool {
	policy := ratelimit.Override{Window: time.Minute, Max: &limit}
	result, err := l.provider.Consume(r.Context(), scope+":"+subject, 1, policy)
	if (err != nil || result.Degraded) && l.log != nil {
		l.log.Log(r.Context(), logger.Error, "account rate limiter degraded", logger.Field{Key: "scope", Value: scope})
	}
	if err != nil || !result.Allowed {
		w.Header().Set("Retry-After", "60")
		httpmiddleware.WriteError(w, http.StatusTooManyRequests, "resource.error.rateLimited", "Too many requests.")
		return false
	}
	return true
}
