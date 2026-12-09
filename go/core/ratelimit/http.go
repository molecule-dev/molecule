package ratelimit

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5/middleware"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type MiddlewareOptions struct {
	Override
	KeyPrefix              string
	Key                    func(*http.Request) string
	SkipFailedRequests     bool
	SkipSuccessfulRequests bool
	Logger                 logger.Logger
}

// CreateMiddleware resolves the application's provider during route setup.
func CreateMiddleware(registry *bond.Registry, options MiddlewareOptions) (func(http.Handler) http.Handler, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return Middleware(provider, options)
}

// Middleware consumes before calling the handler and refunds the specific
// admission when an enabled status filter matches the completed response.
func Middleware(provider Provider, options MiddlewareOptions) (func(http.Handler) http.Handler, error) {
	if provider == nil {
		return nil, errors.New("rate limit: provider is required")
	}
	if _, err := Defaults().Apply(options.Override); err != nil {
		return nil, err
	}
	if options.Max != nil {
		maximum := *options.Max
		options.Max = &maximum
	}
	key := options.Key
	if key == nil {
		key = Peer
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			decision, err := provider.Consume(r.Context(), options.KeyPrefix+key(r), 1, options.Override)
			if (err != nil || decision.Degraded) && options.Logger != nil {
				options.Logger.Log(r.Context(), logger.Error, "rate limiter degraded")
			}
			if err != nil {
				httpmiddleware.WriteError(w, http.StatusServiceUnavailable, "rateLimit.error.unavailable", "Rate limiter is temporarily unavailable.")
				return
			}
			if !SetHeaders(w.Header(), decision) {
				httpmiddleware.WriteJSON(w, http.StatusTooManyRequests, map[string]string{
					"error": httpmiddleware.ErrorMessage(w, "rateLimit.error.tooManyRequests", "Too many requests. Please try again later."),
				})
				return
			}
			if !options.SkipFailedRequests && !options.SkipSuccessfulRequests {
				next.ServeHTTP(w, r)
				return
			}
			response := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
			next.ServeHTTP(response, r)
			failed := response.Status() >= http.StatusBadRequest
			if failed && options.SkipFailedRequests || !failed && options.SkipSuccessfulRequests {
				ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 2*time.Second)
				defer cancel()
				if err := decision.Refund(ctx); err != nil && options.Logger != nil {
					options.Logger.Log(ctx, logger.Warn, "rate limit refund failed")
				}
			}
		})
	}, nil
}

// SetHeaders writes the standard rate-limit headers and returns the admission decision.
func SetHeaders(headers http.Header, decision Result) bool {
	headers.Set("RateLimit-Limit", strconv.FormatInt(decision.Total, 10))
	headers.Set("RateLimit-Remaining", strconv.FormatInt(decision.Remaining, 10))
	reset := decision.ResetAt.Unix()
	if decision.ResetAt.Nanosecond() != 0 {
		reset++
	}
	headers.Set("RateLimit-Reset", strconv.FormatInt(reset, 10))
	if !decision.Allowed {
		headers.Set("Retry-After", strconv.FormatInt(max(1, decision.RetryAfter), 10))
	}
	return decision.Allowed
}

// Peer uses the direct peer by default. A deployment that authenticates a
// reverse proxy can inject its own trusted client-key function.
func Peer(request *http.Request) string {
	peer, _, err := net.SplitHostPort(request.RemoteAddr)
	if err == nil {
		return peer
	}
	if request.RemoteAddr != "" {
		return request.RemoteAddr
	}
	return "unknown"
}
