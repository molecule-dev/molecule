package defaultbonds_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/app"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	"github.com/molecule-dev/molecule/go/core/config"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaultbonds"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/device"
	userresource "github.com/molecule-dev/molecule/go/resources/user"
)

func TestPortableDefaultsWireSQLiteSessionsAndServer(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-portable-bonds.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	testPortableDefaults(t, pool)
}

func TestPortableDefaultsWirePostgreSQLSessionsAndServer(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal(err)
	}
	testPortableDefaults(t, pool)
}

func TestPortableDefaultAccountRoutes(t *testing.T) {
	t.Run("sqlite", func(t *testing.T) {
		pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-portable-accounts.sqlite"))
		if err != nil {
			t.Fatal("could not open isolated SQLite")
		}
		verifyPortableDefaultAccountRoutes(t, pool, false)
	})
	t.Run("postgresql", func(t *testing.T) {
		pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
		if err != nil {
			t.Fatal("could not open isolated PostgreSQL")
		}
		verifyPortableDefaultAccountRoutes(t, pool, true)
	})
}

func verifyPortableDefaultAccountRoutes(t *testing.T, pool database.Pool, preview bool) {
	t.Helper()
	t.Cleanup(func() { _ = pool.Close() })
	const origin = "https://go-portable.example.test"
	env := map[string]string{"JWT_HMAC_SECRET": strings.Repeat("go-portable-", 4), "APP_ORIGIN": origin, "AUTH_SCHEME": "Bearer"}
	if preview {
		env["NODE_ENV"], env["MOL_CROSS_SITE_COOKIES"] = "production", "1"
	}
	registry, err := defaultbonds.NewPortable(defaultbonds.PortableOptions{
		Pool: pool, Store: pool.(database.Stores).DataStore(),
		Env: env,
	})
	if err != nil {
		t.Fatal(err)
	}
	var accountService userresource.AccountService
	server, err := defaulthttp.New(t.Context(), defaulthttp.Options{Registry: registry, Mount: func(ctx context.Context, router chi.Router) error {
		application, err := app.MountPortableAccountRoutes(ctx, router, registry, app.Config{
			PasswordResetOrigin: origin,
		})
		if err == nil {
			t.Cleanup(func() { _ = application.Close() })
			accountService = application.Accounts()
		}
		return err
	}})
	if err != nil {
		t.Fatal(err)
	}
	live := httptest.NewTLSServer(server)
	t.Cleanup(live.Close)
	call := func(method, path, input string, cookies []*http.Cookie, status int) (*http.Response, []byte) {
		t.Helper()
		request, err := http.NewRequestWithContext(t.Context(), method, live.URL+"/api"+path, strings.NewReader(input))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Origin", origin)
		request.Header.Set("Sec-Fetch-Site", "cross-site")
		for _, cookie := range cookies {
			request.AddCookie(cookie)
		}
		reply, err := live.Client().Do(request)
		if err != nil {
			t.Fatal("could not reach the portable account server")
		}
		defer reply.Body.Close()
		body, err := io.ReadAll(io.LimitReader(reply.Body, 16<<10))
		if err != nil || reply.StatusCode != status || reply.Header.Get("Access-Control-Allow-Origin") != origin {
			t.Fatalf("%s %s returned status %d, wanted %d", method, path, reply.StatusCode, status)
		}
		return reply, body
	}
	call(http.MethodGet, "/users/me", "", nil, http.StatusUnauthorized)
	oauth := []struct {
		method, path, input string
		status              int
		key                 string
	}{
		{http.MethodGet, "/users/oauth/go-disabled", "", http.StatusNotFound, "user.error.oauthServerNotConfigured"},
		{http.MethodPost, "/users/log-in/oauth", `{}`, http.StatusBadRequest, "user.error.badRequest"},
		{http.MethodPost, "/users/log-in/oauth", `{"server":"go-disabled","code":"go-opaque-code"}`, http.StatusForbidden, "user.error.oauthStateMismatch"},
	}
	for _, fixture := range oauth {
		_, body := call(fixture.method, fixture.path, fixture.input, nil, fixture.status)
		var reply struct{ ErrorKey string }
		if json.Unmarshal(body, &reply) != nil || reply.ErrorKey != fixture.key {
			t.Fatal("the portable OAuth route did not return its account error key")
		}
	}
	signed, raw := call(http.MethodPost, "/users", `{"username":"go-portable-user","email":"go-portable@example.test","password":"go-login-fixture"}`, nil, http.StatusCreated)
	var account struct{ Props struct{ ID string } }
	if json.Unmarshal(raw, &account) != nil || !uuid.Valid(account.Props.ID) || len(signed.Cookies()) == 0 {
		t.Fatal("portable signup did not establish a cookie session")
	}
	if preview {
		for _, cookie := range signed.Cookies() {
			if !cookie.Secure || !cookie.Partitioned || cookie.SameSite != http.SameSiteNoneMode ||
				(cookie.HttpOnly && !strings.HasPrefix(cookie.Name, "__Host-")) {
				t.Fatal("portable preview did not apply its configured cookie isolation")
			}
		}
	}
	call(http.MethodGet, "/devices", "", signed.Cookies(), http.StatusOK)
	call(http.MethodPatch, "/users/"+account.Props.ID, `{"name":"Go Portable Account"}`, signed.Cookies(), http.StatusOK)
	_, raw = call(http.MethodGet, "/users/me", "", signed.Cookies(), http.StatusOK)
	if !strings.Contains(string(raw), "Go Portable Account") {
		t.Fatal("portable account updates did not persist")
	}
	planPath := "/users/" + account.Props.ID + "/plan"
	call(http.MethodPatch, planPath, `{"planKey":"go-unverified-plan"}`, signed.Cookies(), http.StatusBadRequest)
	_, raw = call(http.MethodPatch, planPath, `{"planKey":""}`, signed.Cookies(), http.StatusOK)
	var plan struct {
		Props struct {
			Key        *string `json:"planKey"`
			AutoRenews *bool   `json:"planAutoRenews"`
		}
	}
	if json.Unmarshal(raw, &plan) != nil || plan.Props.Key == nil || *plan.Props.Key != "" ||
		plan.Props.AutoRenews == nil || *plan.Props.AutoRenews {
		t.Fatal("the portable account did not report its free plan")
	}
	_, raw = call(http.MethodGet, "/users/me", "", signed.Cookies(), http.StatusOK)
	plan.Props.Key, plan.Props.AutoRenews = nil, nil
	if json.Unmarshal(raw, &plan) != nil || plan.Props.Key == nil || *plan.Props.Key != "" ||
		plan.Props.AutoRenews == nil || *plan.Props.AutoRenews {
		t.Fatal("the portable account did not persist its free plan")
	}
	call(http.MethodPost, "/users/"+account.Props.ID+"/password", `{"currentPassword":"go-login-fixture","newPassword":"go-new-login-fixture"}`, signed.Cookies(), http.StatusOK)
	call(http.MethodPost, "/users/logout", "", signed.Cookies(), http.StatusOK)
	call(http.MethodGet, "/devices", "", signed.Cookies(), http.StatusUnauthorized)
	call(http.MethodPost, "/users/log-in", `{"username":"go-portable-user","password":"go-new-login-fixture"}`, nil, http.StatusOK)
	call(http.MethodPost, "/users/forgot-password", `{"email":"go-portable@example.test"}`, nil, http.StatusOK)
	outbox, err := bond.Require[*capture.Provider](registry, emails.Category)
	if err != nil || len(outbox.Messages()) != 1 {
		t.Fatal("portable password recovery did not use the configured capture transport")
	}
	longPassword := "go-" + strings.Repeat("x", 89)
	provisioned := accountService.ProvisionUser(t.Context(), userresource.ProvisionInput{
		Props: userresource.ProvisionProps{Username: new("go-long-provisioned-user")}, Password: &longPassword,
	})
	if provisioned.Status != "created" {
		t.Fatal("portable provisioning did not accept a full scrypt password")
	}
	verified, err := accountService.CheckPassword(t.Context(), provisioned.ID, longPassword)
	if err != nil || !verified {
		t.Fatal("portable account checks could not verify a full scrypt password")
	}
	legacy, err := bcrypt.New(4)
	if err != nil {
		t.Fatal("could not construct the bcrypt test provider")
	}
	legacyPassword := "go-" + strings.Repeat("x", bcrypt.MaxPasswordBytes-3)
	legacyHash, err := legacy.Hash(legacyPassword)
	if err != nil {
		t.Fatal("could not create the legacy credential fixture")
	}
	if _, err := pool.(database.Stores).DataStore().UpdateByID(t.Context(), "usersSecrets", account.Props.ID,
		database.Record{"passwordHash": legacyHash}); err != nil {
		t.Fatal("could not store the legacy credential fixture")
	}
	call(http.MethodPost, "/users/log-in", fmt.Sprintf(`{"username":"go-portable-user","password":%q}`, legacyPassword+"suffix"), nil, http.StatusForbidden)
	call(http.MethodPost, "/users/log-in", fmt.Sprintf(`{"username":"go-portable-user","password":%q}`, legacyPassword), nil, http.StatusOK)
}

func testPortableDefaults(t *testing.T, pool database.Pool) {
	t.Helper()
	ctx := t.Context()
	t.Cleanup(func() { _ = pool.Close() })
	now := time.Date(2026, time.December, 7, 23, 59, 59, 0, time.UTC)
	bindings := map[string]string{
		"JWT_HMAC_SECRET": strings.Repeat("go-test-", 5), "SESSION_SECRET": strings.Repeat("go-cookie-", 5),
		"APP_ORIGIN": "https://app.example.test", "GO_TEST_SETTING": "original",
	}
	stores, ok := pool.(database.Stores)
	if !ok {
		t.Fatal("database pool does not expose its data store")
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
	deviceService, err := bond.Require[*device.Service](registry, device.Category)
	if err != nil {
		t.Fatal("portable device service is missing")
	}
	for _, statement := range []string{`CREATE TABLE users (id TEXT PRIMARY KEY)`, `CREATE TABLE devices (
		id TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL,
		"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
	)`} {
		if _, err := pool.Exec(ctx, statement); err != nil {
			t.Fatal("could not create portable device fixtures")
		}
	}
	userID := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO users (id) VALUES ($1)`, userID); err != nil {
		t.Fatal("could not initialize the portable device owner")
	}
	deviceID, err := deviceService.CreateOrUpdate(ctx, userID, "go-portable-device")
	if err != nil || !uuid.Valid(deviceID) {
		t.Fatal("portable device service did not create a persisted device")
	}
	if found, err := deviceService.ExistsForUser(ctx, userID, deviceID); err != nil || !found {
		t.Fatal("portable device service did not verify device ownership")
	}
	if found, err := deviceService.ExistsForUser(ctx, uuid.New(), deviceID); err != nil || found {
		t.Fatal("portable device service allowed a different owner")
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
	live := httptest.NewServer(server)
	t.Cleanup(live.Close)
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, live.URL+"/api/go-cookie", strings.NewReader(`{"id":"go-value"}`))
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", "https://app.example.test")
	response, err := live.Client().Do(r)
	if err != nil {
		t.Fatal("could not reach the portable HTTP server")
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 1024))
	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"id":"go-value"}` ||
		!strings.HasPrefix(response.Header.Get("Set-Cookie"), "go-session=s%3Afixture.") || response.Header.Get("Access-Control-Allow-Origin") != "https://app.example.test" {
		t.Fatalf("portable middleware chain was not operational, status %d", response.StatusCode)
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

func TestPortableOptionsRedactCredentials(t *testing.T) {
	const fixture = "go-synthetic-private-signing-material"
	options := defaultbonds.PortableOptions{Env: map[string]string{"JWT_HMAC_SECRET": fixture}}
	encoded, err := json.Marshal(options)
	if err != nil || strings.Contains(string(encoded), fixture) || strings.Contains(fmt.Sprintf("%+v %#v", options, options), fixture) {
		t.Fatal("portable default options exposed secret configuration")
	}
}
