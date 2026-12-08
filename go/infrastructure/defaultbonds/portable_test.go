package defaultbonds_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/core/config"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaultbonds"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func TestPortableDefaultsWireSQLiteSessionsAndServer(t *testing.T) {
	ctx := t.Context()
	pool, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "go-portable-bonds.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	now := time.Date(2026, time.December, 7, 23, 59, 59, 0, time.UTC)
	bindings := map[string]string{
		"JWT_HMAC_SECRET": strings.Repeat("go-test-", 5), "SESSION_SECRET": strings.Repeat("go-cookie-", 5),
		"APP_ORIGIN": "https://app.example.test", "GO_TEST_SETTING": "original",
	}
	stores, ok := pool.(database.Stores)
	if !ok {
		t.Fatal("SQLite pool does not expose its data store")
	}
	store := stores.DataStore()
	registry, err := defaultbonds.NewPortable(defaultbonds.PortableOptions{Env: bindings, Pool: pool, Store: store, Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	if provider, ok := bond.Get[database.Pool](registry, database.Category); !ok || provider != pool || provider.Ping(ctx) != nil {
		t.Fatal("portable database pool not wired")
	}
	if provider, ok := bond.Get[database.DataStore](registry, database.StoreCategory); !ok || provider != store {
		t.Fatal("portable database store not paired")
	}
	if !database.HasMigrator(registry) {
		t.Fatal("portable database migrator not wired")
	}
	settings, err := bond.Require[config.Mutable](registry, config.Category)
	if err != nil {
		t.Fatal(err)
	}
	bindings["GO_TEST_SETTING"] = "mutated external map"
	if value := config.Get(settings, "GO_TEST_SETTING", ""); value != "original" {
		t.Fatalf("scoped config changed with external map: %q", value)
	}
	if err := settings.Set("GO_TEST_SETTING", "app-local"); err != nil || bindings["GO_TEST_SETTING"] == "app-local" {
		t.Fatal("scoped config write changed the external map")
	}
	credential, err := bond.Require[jwt.ClaimsProvider](registry, jwt.ClaimsCategory)
	if err != nil {
		t.Fatal(err)
	}
	issuer, err := bond.Require[jwt.Provider](registry, jwt.Category)
	if err != nil {
		t.Fatal(err)
	}
	token, err := credential.Sign(map[string]any{"userId": "go-user", "deviceId": "go-device"})
	if err != nil {
		t.Fatal("portable claim signing failed")
	}
	identity, err := issuer.Verify(token, now)
	if err != nil || identity.UserID != "go-user" || identity.DeviceID != "go-device" || !identity.ExpiresAt.After(now) {
		t.Fatal("portable session was not verifiable through the typed JWT bond")
	}
	if _, ok := bond.Get[password.Provider](registry, password.Category); !ok {
		t.Fatal("default password provider is missing")
	}
	transport, err := bond.Require[*capture.Provider](registry, emails.Category)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := transport.SendMail(ctx, emails.Message{To: []mail.Address{{Address: "go-capture@example.test"}}, Subject: "go-local recovery"}); err != nil || len(transport.Messages()) != 1 {
		t.Fatal("default email was not captured locally")
	}
	server, err := defaulthttp.New(ctx, defaulthttp.Options{
		Registry: registry, Mount: func(_ context.Context, router chi.Router) error {
			router.Post("/go-cookie", func(w http.ResponseWriter, r *http.Request) {
				if err := httpmiddleware.SetHonoCookie(w, r, "go-session", "fixture", httpmiddleware.HonoCookieOptions{Signed: true}); err != nil {
					t.Error("configured cookie signing failed")
				}
				httpmiddleware.WriteJSON(w, http.StatusOK, httpmiddleware.ParsedBody(r).Value)
			})
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequestWithContext(ctx, http.MethodPost, "/api/go-cookie", strings.NewReader(`{"id":"go-value"}`))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", "https://app.example.test")
	response := httptest.NewRecorder()
	server.ServeHTTP(response, r)
	if response.Code != http.StatusOK || response.Body.String() != `{"id":"go-value"}` ||
		!strings.HasPrefix(response.Header().Get("Set-Cookie"), "go-session=s%3Afixture.") || response.Header().Get("Access-Control-Allow-Origin") != "https://app.example.test" {
		t.Fatalf("portable middleware chain was not operational, status %d", response.Code)
	}
}

func TestPortableDefaultsRejectIncompleteProviderConfiguration(t *testing.T) {
	if _, err := defaultbonds.NewPortable(defaultbonds.PortableOptions{}); err == nil || !strings.Contains(err.Error(), "JWT_HMAC_SECRET") {
		t.Fatal("default registry accepted missing JWT signing key")
	}
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-missing-store.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	if registry, err := defaultbonds.NewPortable(defaultbonds.PortableOptions{Pool: pool}); err == nil || registry != nil {
		t.Fatal("default registry accepted an unmatched database pool")
	}
}
