package httpmiddleware

import (
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/molecule-dev/molecule/go/core/logger"
)

// RequestLog logs status, request duration, method, and route pattern. It
// excludes URLs, query parameters, cookies, headers and request bodies.
func RequestLog(transport logger.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			response := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
			next.ServeHTTP(response, r)
			pattern := ""
			if route := chi.RouteContext(r.Context()); route != nil {
				pattern = route.RoutePattern()
			}
			status := response.Status()
			if status == 0 {
				status = http.StatusOK
			}
			transport.Log(r.Context(), logger.Info, "HTTP request",
				logger.Field{Key: "method", Value: r.Method},
				logger.Field{Key: "route", Value: pattern},
				logger.Field{Key: "status", Value: status},
				logger.Field{Key: "duration", Value: time.Since(start)},
			)
		})
	}
}
