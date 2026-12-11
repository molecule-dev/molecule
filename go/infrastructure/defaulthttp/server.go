// Package defaulthttp assembles the portable Molecule HTTP server contract.
package defaulthttp

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"time"

	"github.com/go-chi/chi/v5"
	chiserver "github.com/molecule-dev/molecule/go/bonds/server/chi"
	"github.com/molecule-dev/molecule/go/core/errortracking"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type Middleware = func(http.Handler) http.Handler

const ErrorResponderCategory = "server:error-responder"

// ErrorResponder writes an error before the response has been committed.
type ErrorResponder func(http.ResponseWriter, *http.Request, any)

type Options struct {
	Registry         *bond.Registry
	Migrate          func(context.Context) error
	Setup            func(context.Context, *bond.Registry) error
	AfterSetup       func(context.Context, *bond.Registry) error
	Mount            func(context.Context, chi.Router) error
	APIRouter        chi.Router // Optional preconfigured router mounted under /api.
	BeforeBodyParser func(context.Context, chi.Router) error
	BeforeAPI        Middleware
	// Lifecycle is bonded before migrations and application setup so dependencies
	// can register their health checks and shutdown hooks at startup.
	Lifecycle processlifecycle.Provider
	// DisableLifecycle leaves probe and process-signal ownership with the caller.
	DisableLifecycle bool
	Configuration    *secrets.Service // Optional startup diagnostics for declared secrets.
	TLS              *tls.Config
	ClientAddress    func(*http.Request) netip.Addr
	Production       bool
	Clock            func() time.Time
}

func New(ctx context.Context, options Options) (http.Handler, error) {
	return handler(ctx, options, serverRegistry(options.Registry))
}

func serverRegistry(registry *bond.Registry) *bond.Registry {
	if registry == nil {
		return new(bond.Registry)
	}
	return registry
}

// ServerCreatedHook attaches a capability to the listener's actual HTTP server.
type ServerCreatedHook func(context.Context, *http.Server) error

// NewHTTPServer assembles the API and runs per-server hooks before the caller starts serving.
func NewHTTPServer(ctx context.Context, address string, options Options, hooks ...ServerCreatedHook) (*http.Server, error) {
	registry := serverRegistry(options.Registry)
	api, err := handler(ctx, options, registry)
	if err != nil {
		return nil, err
	}
	server := &http.Server{
		Addr: address, Handler: api, IdleTimeout: 65 * time.Second, ReadHeaderTimeout: 66 * time.Second,
	}
	if options.TLS != nil {
		server.TLSConfig = options.TLS.Clone()
	}
	for _, hook := range hooks {
		if hook == nil {
			return nil, errors.New("server: server-created hook must be a function")
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if err := hook(ctx, server); err != nil {
			return nil, err
		}
	}
	if provider, ok := bond.Get[realtime.HTTPAttacher](registry, realtime.Category); ok {
		if err := provider.AttachHTTPServer(ctx, server); err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return server, nil
}

func handler(ctx context.Context, options Options, registry *bond.Registry) (http.Handler, error) {
	if options.Mount == nil && options.APIRouter == nil {
		return nil, errors.New("server: an API route mount is required")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if options.DisableLifecycle && options.Lifecycle != nil {
		return nil, errors.New("server: an explicit lifecycle provider needs lifecycle wiring")
	}
	if options.Lifecycle != nil {
		if err := processlifecycle.SetProvider(registry, options.Lifecycle); err != nil {
			return nil, err
		}
	}
	if options.Migrate != nil {
		if err := options.Migrate(ctx); err != nil {
			return nil, err
		}
	}
	if options.Setup != nil {
		if err := options.Setup(ctx, registry); err != nil {
			return nil, err
		}
	}
	if options.AfterSetup != nil {
		if err := options.AfterSetup(ctx, registry); err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	bodyParser, hasBody := bond.Get[Middleware](registry, httpmiddleware.BodyParserCategory)
	cookies, hasCookies := bond.Get[Middleware](registry, httpmiddleware.CookieParserCategory)
	cors, hasCORS := bond.Get[Middleware](registry, httpmiddleware.CORSCategory)
	if !hasBody || !hasCookies || !hasCORS {
		return nil, errors.New("server: configure the body parser, cookie parser and CORS bonds before startup")
	}
	root := chiserver.NewRouter()
	api := options.APIRouter
	if api == nil {
		api = chiserver.NewRouter()
	}
	if options.Mount != nil {
		if err := options.Mount(ctx, api); err != nil {
			return nil, err
		}
	}
	responder, found := bond.Get[ErrorResponder](registry, ErrorResponderCategory)
	if !found {
		responder = ExpressErrorResponder(registry)
	}
	root.Use(recoverRequest(responder), secureResponseHeaders(options.Production), addressContext(options.ClientAddress))
	routes := chi.Router(root)
	if options.BeforeBodyParser != nil {
		root.Use(cors, cookies)
		if err := options.BeforeBodyParser(ctx, root); err != nil {
			return nil, err
		}
		routes = root.With(bodyParser)
	} else {
		root.Use(bodyParser, cookies, cors)
	}
	apiParent := routes
	if options.BeforeAPI != nil {
		apiParent = routes.With(options.BeforeAPI)
	}
	apiParent.Mount("/api", api)
	clock := options.Clock
	if clock == nil {
		clock = time.Now
	}
	health := func(w http.ResponseWriter, _ *http.Request) {
		httpmiddleware.WriteJSON(w, http.StatusOK, struct {
			Status    string `json:"status"`
			Timestamp string `json:"timestamp"`
		}{"ok", clock().UTC().Format("2006-01-02T15:04:05.000Z")})
	}
	routes.Get("/health", health)
	routes.Head("/health", health)
	return root, nil
}

func secureResponseHeaders(production bool) Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			setSecurityHeaders(w.Header(), production)
			next.ServeHTTP(w, r)
		})
	}
}

func setSecurityHeaders(header http.Header, production bool) {
	header.Set("X-Content-Type-Options", "nosniff")
	header.Set("X-Frame-Options", "DENY")
	header.Set("X-XSS-Protection", "0")
	header.Set("Referrer-Policy", "strict-origin-when-cross-origin")
	header.Set("Content-Security-Policy", "frame-ancestors 'none'")
	if production {
		header.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload")
	}
}

type addressKey struct{}

// ClientAddress returns the trusted hosting address, or the socket address by default.
func ClientAddress(r *http.Request) netip.Addr {
	value, _ := r.Context().Value(addressKey{}).(netip.Addr)
	return value
}

func addressContext(resolve func(*http.Request) netip.Addr) Middleware {
	if resolve == nil {
		resolve = func(r *http.Request) netip.Addr {
			host, _, err := net.SplitHostPort(r.RemoteAddr)
			if err != nil {
				host = r.RemoteAddr
			}
			ip, _ := netip.ParseAddr(host)
			return ip.Unmap()
		}
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := context.WithValue(r.Context(), addressKey{}, resolve(r))
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

type commitWriter struct {
	http.ResponseWriter
	committed bool
}

func (w *commitWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *commitWriter) WriteHeader(status int) {
	if status >= 200 || status == http.StatusSwitchingProtocols {
		w.committed = true
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *commitWriter) Write(data []byte) (int, error) {
	w.committed = true
	return w.ResponseWriter.Write(data)
}

func (w *commitWriter) FlushError() error {
	if err := http.NewResponseController(w.ResponseWriter).Flush(); err != nil {
		return err
	}
	w.committed = true
	return nil
}

func (w *commitWriter) Flush() { _ = w.FlushError() }

func (w *commitWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, stream, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		w.committed = true
	}
	return conn, stream, err
}

func recoverRequest(respond ErrorResponder) Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			writer := &commitWriter{ResponseWriter: w}
			defer func() {
				if failure := recover(); failure != nil {
					if failure == http.ErrAbortHandler || writer.committed {
						panic(http.ErrAbortHandler)
					}
					w.Header().Del("Set-Cookie")
					w.Header().Del("Content-Length")
					respond(w, r, failure)
				}
			}()
			next.ServeHTTP(writer, r)
		})
	}
}

// ExpressErrorResponder preserves authorization and tagged responses and reports unexpected failures.
func ExpressErrorResponder(registry *bond.Registry) ErrorResponder {
	return func(w http.ResponseWriter, r *http.Request, failure any) {
		if message, ok := failure.(string); ok && (message == "Unauthorized" || message == "Unauthorized.") {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(message))
			return
		}
		if err, ok := failure.(error); ok {
			if tagged, public := httpmiddleware.ClassifyTaggedError(err); public {
				if tagged.Body.Error == "" {
					tagged.Body.Error = "Error"
				}
				httpmiddleware.WriteJSON(w, tagged.Status, tagged.Body)
				if tagged.Status >= 500 {
					logRequestFailure(r, registry, logger.Warn, "HTTP request needs application configuration",
						logger.Field{Key: "errorKey", Value: tagged.Body.ErrorKey})
				}
				return
			}
		}
		internalServerError(w, r, failure)
		safeError := fmt.Errorf("unexpected HTTP handler failure (%T)", failure)
		logRequestFailure(r, registry, logger.Error, safeError.Error())
		tracker, _ := errortracking.GetProvider(registry)
		var route string
		if routing := chi.RouteContext(r.Context()); routing != nil {
			route = routing.RoutePattern()
		}
		errortracking.Tracker{Provider: tracker}.CaptureException(r.Context(), safeError, errortracking.Context{
			Tags:    map[string]any{"source": "express"},
			Request: &errortracking.Request{Method: r.Method, URL: route},
		})
	}
}

func logRequestFailure(r *http.Request, registry *bond.Registry, level logger.Level, message string, fields ...logger.Field) {
	if log, ok := bond.Get[logger.Logger](registry, logger.Category); ok {
		defer func() { _ = recover() }()
		log.Log(r.Context(), level, message, fields...)
	}
}

func internalServerError(w http.ResponseWriter, _ *http.Request, _ any) {
	httpmiddleware.WriteJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal Server Error"})
}
