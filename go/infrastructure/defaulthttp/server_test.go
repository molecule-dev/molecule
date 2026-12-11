package defaulthttp_test

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type attachRealtimeFixture func(context.Context, *http.Server) error

type missingFixtureConfiguration struct{}

func (missingFixtureConfiguration) Error() string    { return "Configure the fixture integration." }
func (missingFixtureConfiguration) StatusCode() int  { return http.StatusServiceUnavailable }
func (missingFixtureConfiguration) ErrorKey() string { return "config.notConfigured" }

func (attach attachRealtimeFixture) AttachHTTPServer(ctx context.Context, server *http.Server) error {
	return attach(ctx, server)
}

func TestPreparedServerRunsStartupAndAttachmentBeforeLiveHTTP(t *testing.T) {
	var order []string
	var attached *http.Server
	startup := defaulthttp.Options{
		Migrate: func(context.Context) error {
			order = append(order, "migrate")
			return nil
		},
		Setup: func(_ context.Context, registry *bond.Registry) error {
			order = append(order, "bonds")
			cors, err := httpmiddleware.NewHonoCORS(httpmiddleware.HonoCORSDefaults(nil))
			if err != nil {
				return err
			}
			return errors.Join(
				bond.Register(registry, httpmiddleware.BodyParserCategory, httpmiddleware.HonoBodyParser),
				bond.Register(registry, httpmiddleware.CookieParserCategory, httpmiddleware.HonoCookieParser),
				bond.Register(registry, httpmiddleware.CORSCategory, cors),
				bond.Register(registry, realtime.Category, attachRealtimeFixture(func(_ context.Context, server *http.Server) error {
					order = append(order, "realtime")
					attached = server
					return nil
				})),
			)
		},
		AfterSetup: func(_ context.Context, registry *bond.Registry) error {
			order = append(order, "after")
			_, err := bond.Require[defaulthttp.Middleware](registry, httpmiddleware.BodyParserCategory)
			return err
		},
		BeforeAPI: func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("X-Molecule-API", "go-pre-api")
				next.ServeHTTP(w, r)
			})
		},
		Mount: func(_ context.Context, router chi.Router) error {
			order = append(order, "mount")
			router.Get("/go-native", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
			return nil
		},
	}
	server, err := defaulthttp.NewHTTPServer(t.Context(), "127.0.0.1:0", startup,
		func(_ context.Context, server *http.Server) error {
			order = append(order, "first")
			api := server.Handler
			server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/go-same-port" {
					w.WriteHeader(http.StatusNoContent)
					return
				}
				api.ServeHTTP(w, r)
			})
			return nil
		},
		func(context.Context, *http.Server) error {
			order = append(order, "second")
			return nil
		})
	if err != nil || attached != server || strings.Join(order, "/") != "migrate/bonds/after/mount/first/second/realtime" {
		t.Fatalf("server startup order = %v, %v", order, err)
	}
	if server.IdleTimeout != 65*time.Second || server.ReadHeaderTimeout != 66*time.Second {
		t.Fatal("the server did not apply the canonical keep-alive settings")
	}
	listener, err := new(net.ListenConfig).Listen(t.Context(), "tcp", server.Addr)
	if err != nil {
		t.Fatal(err)
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- server.Serve(listener) }()
	t.Cleanup(func() {
		if err := server.Close(); err != nil {
			t.Error(err)
		}
		if err := <-serveErr; !errors.Is(err, http.ErrServerClosed) {
			t.Error(err)
		}
	})
	client := &http.Client{Timeout: 5 * time.Second}
	defer client.CloseIdleConnections()
	for _, probe := range []struct {
		path, apiMarker string
		status          int
	}{
		{"/api/go-native", "go-pre-api", http.StatusNoContent},
		{"/go-same-port", "", http.StatusNoContent},
		{"/health", "", http.StatusOK},
	} {
		response, err := client.Get("http://" + listener.Addr().String() + probe.path)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != probe.status || response.Header.Get("X-Molecule-API") != probe.apiMarker {
			t.Fatalf("unexpected response at %s: %d, %v", probe.path, response.StatusCode, response.Header)
		}
	}
}

func TestPreparedServerStopsStartupAtMigrationOrHookFailure(t *testing.T) {
	failure := errors.New("go startup fixture failure")
	options := defaulthttp.Options{
		APIRouter: chi.NewRouter(),
		Migrate:   func(context.Context) error { return failure },
		Setup: func(context.Context, *bond.Registry) error {
			t.Error("setup ran after a failed migration")
			return nil
		},
	}
	later := func(context.Context, *http.Server) error {
		t.Error("prepared server continued after a startup error")
		return nil
	}
	if server, err := defaulthttp.NewHTTPServer(t.Context(), "", options, later); server != nil || !errors.Is(err, failure) {
		t.Fatalf("failed migration returned a server or dropped its error: %v", err)
	}
	options.Migrate = nil
	options.Setup = func(_ context.Context, registry *bond.Registry) error {
		cors, err := httpmiddleware.NewHonoCORS(httpmiddleware.HonoCORSDefaults(nil))
		if err != nil {
			return err
		}
		return errors.Join(
			bond.Register(registry, httpmiddleware.BodyParserCategory, httpmiddleware.HonoBodyParser),
			bond.Register(registry, httpmiddleware.CookieParserCategory, httpmiddleware.HonoCookieParser),
			bond.Register(registry, httpmiddleware.CORSCategory, cors),
		)
	}
	stopping := func(context.Context, *http.Server) error { return failure }
	if server, err := defaulthttp.NewHTTPServer(t.Context(), "", options, stopping, later); server != nil || !errors.Is(err, failure) {
		t.Fatalf("failed hook returned a server or dropped its error: %v", err)
	}
}

func TestPortableServerMountMiddlewareAndHealth(t *testing.T) {
	var order []string
	config := defaulthttp.Options{
		Production: true,
		Clock:      func() time.Time { return time.Date(2026, time.December, 7, 23, 59, 59, 321_000_000, time.UTC) },
		Setup: func(_ context.Context, registry *bond.Registry) error {
			order = append(order, "setup")
			cors, err := httpmiddleware.NewHonoCORS(httpmiddleware.HonoCORSDefaults(map[string]string{"APP_ORIGIN": "https://app.example.test"}))
			if err != nil {
				return err
			}
			return errors.Join(
				bond.Register(registry, httpmiddleware.BodyParserCategory, httpmiddleware.HonoBodyParser),
				bond.Register(registry, httpmiddleware.CookieParserCategory, httpmiddleware.HonoCookieParser),
				bond.Register(registry, httpmiddleware.CORSCategory, cors),
			)
		},
		ClientAddress: func(*http.Request) netip.Addr { return netip.MustParseAddr("192.0.2.10") },
		BeforeBodyParser: func(_ context.Context, router chi.Router) error {
			order = append(order, "raw")
			router.Post("/go-raw", func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				cookies := httpmiddleware.IncomingCookies(r)
				httpmiddleware.WriteJSON(w, http.StatusOK, map[string]any{"body": string(body), "cookie": cookies.Unsigned["go-test"]})
			})
			return nil
		},
		Mount: func(_ context.Context, router chi.Router) error {
			order = append(order, "api")
			router.Post("/echo", func(w http.ResponseWriter, r *http.Request) {
				httpmiddleware.WriteJSON(w, http.StatusOK, map[string]any{
					"body": httpmiddleware.ParsedBody(r).Value, "clientAddress": defaulthttp.ClientAddress(r).String(),
				})
			})
			router.Get("/go-error", func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Set-Cookie", "go-test=incomplete")
				panic("go-private-fixture-detail")
			})
			router.Get("/go-tagged", func(http.ResponseWriter, *http.Request) {
				panic(missingFixtureConfiguration{})
			})
			router.Get("/go-unauthorized", func(http.ResponseWriter, *http.Request) {
				panic("Unauthorized.")
			})
			return nil
		},
	}
	handler, err := defaulthttp.New(t.Context(), config)
	if err != nil || strings.Join(order, "/") != "setup/api/raw" {
		t.Fatalf("server setup order = %v, %v", order, err)
	}
	request := func(method, route, body string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequestWithContext(t.Context(), method, route, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", "https://app.example.test")
		r.Header.Set("Cookie", "go-test=go-cookie")
		r.Header.Set("X-Forwarded-For", "198.51.100.25")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	health := request(http.MethodGet, "/health", "")
	if health.Code != http.StatusOK || health.Body.String() != `{"status":"ok","timestamp":"2026-12-07T23:59:59.321Z"}` ||
		health.Header().Get("X-Content-Type-Options") != "nosniff" || health.Header().Get("X-Frame-Options") != "DENY" ||
		health.Header().Get("Strict-Transport-Security") != "max-age=31536000; includeSubDomains; preload" ||
		health.Header().Get("Access-Control-Allow-Origin") != "https://app.example.test" {
		t.Fatalf("health = %d %s %v", health.Code, health.Body, health.Header())
	}
	raw := request(http.MethodPost, "/go-raw", "go-raw-unparsed")
	if raw.Code != http.StatusOK || raw.Body.String() != `{"body":"go-raw-unparsed","cookie":"go-cookie"}` {
		t.Fatalf("raw route = %d %s", raw.Code, raw.Body)
	}
	echo := request(http.MethodPost, "/api/echo", `{"test":"go-value"}`)
	if echo.Code != http.StatusOK || echo.Body.String() != `{"body":{"test":"go-value"},"clientAddress":"192.0.2.10"}` {
		t.Fatalf("API mounted route = %d %s", echo.Code, echo.Body)
	}
	if shadow := request(http.MethodPost, "/echo", `{"test":"go-value"}`); shadow.Code != http.StatusNotFound {
		t.Fatalf("API route leaked outside /api: %d", shadow.Code)
	}
	routeError := request(http.MethodGet, "/api/go-error", "")
	if routeError.Code != http.StatusInternalServerError || routeError.Body.String() != `{"error":"Internal Server Error"}` ||
		routeError.Header().Get("Set-Cookie") != "" || routeError.Header().Get("Content-Security-Policy") == "" {
		t.Fatalf("panic response = %d %s %v", routeError.Code, routeError.Body, routeError.Header())
	}
	tagged := request(http.MethodGet, "/api/go-tagged", "")
	if tagged.Code != http.StatusServiceUnavailable || tagged.Body.String() != `{"error":"Configure the fixture integration.","errorKey":"config.notConfigured"}` {
		t.Fatal("the canonical server did not preserve a tagged setup error")
	}
	unauthorized := request(http.MethodGet, "/api/go-unauthorized", "")
	if unauthorized.Code != http.StatusUnauthorized || unauthorized.Body.String() != "Unauthorized." {
		t.Fatal("the canonical server did not preserve an authorization failure")
	}
}

func TestPortableServerRequiresBondsBeforeMount(t *testing.T) {
	option := defaulthttp.Options{Mount: func(context.Context, chi.Router) error {
		t.Error("registered routes before verifying provider prerequisites")
		return nil
	}}
	if _, err := defaulthttp.New(t.Context(), option); err == nil {
		t.Fatal("server accepted missing middleware")
	}
	failure := errors.New("go-test database migration failed")
	option.Setup = func(context.Context, *bond.Registry) error { return failure }
	if _, err := defaulthttp.New(t.Context(), option); !errors.Is(err, failure) {
		t.Fatalf("setup error = %v", err)
	}
}

func TestPortableServerMountedNativeRouterLive(t *testing.T) {
	api := chi.NewRouter()
	methods := []string{http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodHead, http.MethodTrace}
	for _, method := range methods {
		api.MethodFunc(method, "/go-molecule", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("X-Molecule-Method", r.Method)
			w.WriteHeader(http.StatusNoContent)
		})
	}
	api.Get("/go-address", func(w http.ResponseWriter, r *http.Request) {
		if !defaulthttp.ClientAddress(r).IsLoopback() {
			t.Error("portable server did not preserve the direct connection address")
		}
		w.WriteHeader(http.StatusNoContent)
	})
	handler, err := defaulthttp.New(t.Context(), defaulthttp.Options{
		APIRouter: api,
		Setup: func(_ context.Context, registry *bond.Registry) error {
			cors, err := httpmiddleware.NewHonoCORS(httpmiddleware.HonoCORSDefaults(nil))
			if err != nil {
				return err
			}
			return errors.Join(
				bond.Register(registry, httpmiddleware.BodyParserCategory, httpmiddleware.HonoBodyParser),
				bond.Register(registry, httpmiddleware.CookieParserCategory, httpmiddleware.HonoCookieParser),
				bond.Register(registry, httpmiddleware.CORSCategory, cors),
			)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	defer server.Close()
	request := func(method, path string, expectedStatus int, expectedMethod string) {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), method, server.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		result, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer result.Body.Close()
		if result.StatusCode != expectedStatus || result.Header.Get("X-Molecule-Method") != expectedMethod ||
			result.Header.Get("Strict-Transport-Security") != "" ||
			result.Header.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("native router received unexpected headers or status for %s %s", method, path)
		}
	}
	for _, method := range methods {
		request(method, "/api/go-molecule", http.StatusNoContent, method)
	}
	request(http.MethodOptions, "/api/go-molecule", http.StatusNoContent, "")
	request(http.MethodGet, "/api/go-address", http.StatusNoContent, "")
	request(http.MethodGet, "/go-molecule", http.StatusNotFound, "")
	request(http.MethodGet, "/health", http.StatusOK, "")
}
