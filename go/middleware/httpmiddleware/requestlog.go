package httpmiddleware

import (
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/molecule-dev/molecule/go/core/logger"
)

const RequestLoggingCategory = "middleware:request-logging:factory"

type RequestLoggingOptions struct {
	ExcludePaths  []string
	BaseFields    map[string]any
	ResolveFields func(*http.Request, int) map[string]any
	Clock         func() time.Time
}

// RequestLog logs status, request duration, method, and route pattern. It
// excludes URLs, query parameters, cookies, headers and request bodies.
func RequestLog(transport logger.Logger) func(http.Handler) http.Handler {
	return NewRequestLog(transport, RequestLoggingOptions{})
}

func NewRequestLog(transport logger.Logger, options RequestLoggingOptions) func(http.Handler) http.Handler {
	paths := slices.Clone(options.ExcludePaths)
	if options.ExcludePaths == nil {
		paths = []string{"/health"}
	}
	base := maps.Clone(options.BaseFields)
	clock := options.Clock
	if clock == nil {
		clock = time.Now
	}
	return func(next http.Handler) http.Handler {
		if transport == nil {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if slices.Contains(paths, r.URL.Path) {
				next.ServeHTTP(w, r)
				return
			}
			start := clock()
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
			duration := clock().Sub(start)
			fields := requestFields(base, options.ResolveFields, r, status)
			fields["event"], fields["method"], fields["route"], fields["path"] = "http.request", r.Method, pattern, pattern
			fields["status"], fields["duration"], fields["duration_ms"] = status, duration, duration.Milliseconds()
			ordered := make([]logger.Field, 0, len(fields))
			for _, key := range slices.Sorted(maps.Keys(fields)) {
				ordered = append(ordered, logger.Field{Key: key, Value: fields[key]})
			}
			level := logger.Info
			if status >= 500 {
				level = logger.Error
			} else if status >= 400 {
				level = logger.Warn
			}
			transport.Log(r.Context(), level, "HTTP request", ordered...)
		})
	}
}

func requestFields(base map[string]any, resolve func(*http.Request, int) map[string]any, request *http.Request, status int) map[string]any {
	fields := make(map[string]any, len(base)+8)
	appendFields := func(values map[string]any) {
		for key, value := range values {
			name := strings.ToLower(strings.ReplaceAll(strings.ReplaceAll(key, "_", ""), "-", ""))
			if strings.Contains(name, "authorization") || strings.Contains(name, "cookie") || strings.Contains(name, "password") || strings.Contains(name, "token") ||
				strings.Contains(name, "secret") || strings.Contains(name, "apikey") || name == "headers" || name == "query" || name == "url" || name == "body" {
				continue
			}
			fields[key] = value
		}
	}
	appendFields(base)
	if resolve != nil {
		func() { defer func() { _ = recover() }(); appendFields(resolve(request, status)) }()
	}
	return fields
}
