// Package defaulthttp assembles the portable Molecule HTTP server contract.
package defaulthttp

import (
	"bufio"
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"time"

	"github.com/go-chi/chi/v5"
	chiserver "github.com/molecule-dev/molecule/go/bonds/server/chi"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type Middleware = func(http.Handler) http.Handler

type Options struct {
	Registry         *bond.Registry
	Setup            func(context.Context, *bond.Registry) error
	Mount            func(context.Context, chi.Router) error
	APIRouter        chi.Router // Optional preconfigured router mounted under /api.
	BeforeBodyParser func(context.Context, chi.Router) error
	ClientAddress    func(*http.Request) netip.Addr
	Production       bool
	Clock            func() time.Time
}

func New(ctx context.Context, options Options) (http.Handler, error) {
	if options.Mount == nil && options.APIRouter == nil {
		return nil, errors.New("server: an API route mount is required")
	}
	registry := options.Registry
	if registry == nil {
		registry = new(bond.Registry)
	}
	if options.Setup != nil {
		if err := options.Setup(ctx, registry); err != nil {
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
	root.Use(recoverRequest, secureResponseHeaders(options.Production), addressContext(options.ClientAddress))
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
	if options.Mount != nil {
		if err := options.Mount(ctx, api); err != nil {
			return nil, err
		}
	}
	routes.Mount("/api", api)
	clock := options.Clock
	if clock == nil {
		clock = time.Now
	}
	routes.Get("/health", func(w http.ResponseWriter, _ *http.Request) {
		httpmiddleware.WriteJSON(w, http.StatusOK, struct {
			Status    string `json:"status"`
			Timestamp string `json:"timestamp"`
		}{"ok", clock().UTC().Format("2006-01-02T15:04:05.000Z")})
	})
	return root, nil
}

func secureResponseHeaders(production bool) Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			header := w.Header()
			header.Set("X-Content-Type-Options", "nosniff")
			header.Set("X-Frame-Options", "DENY")
			header.Set("X-XSS-Protection", "0")
			header.Set("Referrer-Policy", "strict-origin-when-cross-origin")
			header.Set("Content-Security-Policy", "frame-ancestors 'none'")
			if production {
				header.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload")
			}
			next.ServeHTTP(w, r)
		})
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

func recoverRequest(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writer := &commitWriter{ResponseWriter: w}
		defer func() {
			if failure := recover(); failure != nil {
				if failure == http.ErrAbortHandler || writer.committed {
					panic(http.ErrAbortHandler)
				}
				w.Header().Del("Set-Cookie")
				w.Header().Del("Content-Length")
				httpmiddleware.WriteJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal Server Error"})
			}
		}()
		next.ServeHTTP(writer, r)
	})
}
