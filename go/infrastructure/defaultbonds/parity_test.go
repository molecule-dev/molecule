package defaultbonds_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"path/filepath"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/app"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/bonds/ratelimit/memory"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaultbonds"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/device"
	"github.com/molecule-dev/molecule/go/resources/payment"
)

type captureAnalytics struct {
	events []analytics.Event
}

func (a *captureAnalytics) Identify(context.Context, analytics.User) error { return nil }
func (a *captureAnalytics) Page(context.Context, analytics.PageView) error { return nil }
func (a *captureAnalytics) Track(_ context.Context, event analytics.Event) error {
	a.events = append(a.events, event)
	return nil
}

type captureBondLogger struct {
	entries []struct {
		level   logger.Level
		message string
	}
}

func (l *captureBondLogger) Log(_ context.Context, level logger.Level, message string, _ ...logger.Field) {
	l.entries = append(l.entries, struct {
		level   logger.Level
		message string
	}{level: level, message: message})
}

func TestStandardBondsHandlersMiddlewareAndSchemasParity(t *testing.T) {
	ctx := t.Context()
	pool, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "standard-parity.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })

	key := rand.Text() + rand.Text()
	opts := defaultbonds.StandardOptions{
		SecretValues: map[string]string{"JWT_SECRET": key},
		Database:     pool,
	}
	// StandardOptions redacts credentials in String/GoString/JSON.
	encoded, err := json.Marshal(opts)
	if err != nil || strings.Contains(string(encoded), key) || strings.Contains(fmt.Sprintf("%v %#v", opts, opts), key) {
		t.Fatal("StandardOptions exposed secret configuration")
	}

	registry, err := defaultbonds.NewStandard(opts)
	if err != nil {
		t.Fatal(err)
	}

	// UploadParserCategory and device.Category must be bonded by NewStandard.
	if _, ok := bond.Get[func(httpmiddleware.UploadOptions) (func(http.Handler) http.Handler, error)](registry, httpmiddleware.UploadParserCategory); !ok {
		t.Fatal("standard bonds missing UploadParserCategory")
	}
	if _, ok := bond.Get[*device.Service](registry, device.Category); !ok {
		t.Fatal("standard bonds missing device service when database is configured")
	}

	// Composable setup helpers.
	if err := defaultbonds.SetupDefaultAnalytics(registry); err != nil {
		t.Fatal(err)
	}
	if err := analytics.Track(ctx, registry, analytics.Event{Name: "noop.test"}); err != nil {
		t.Fatalf("SetupDefaultAnalytics failed: %v", err)
	}
	capEmail, err := defaultbonds.SetupEmailsCapture(registry)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := capEmail.SendMail(ctx, emails.Message{To: []mail.Address{{Address: "u@example.test"}}, Subject: "test"}); err != nil || len(capEmail.Messages()) != 1 {
		t.Fatal("SetupEmailsCapture did not bind capture provider")
	}
	if _, err := defaultbonds.SetupRateLimitMemory(registry, nil); err != nil {
		t.Fatal(err)
	}
	catalog, err := payment.NewCatalog()
	if err != nil {
		t.Fatal(err)
	}
	store := pool.(database.Stores).DataStore()
	ledger, err := payment.NewLedger(store, pool, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := defaultbonds.SetupPaymentServices(registry, catalog, ledger); err != nil {
		t.Fatal(err)
	}
	if _, ok := bond.Get[payments.PlanService](registry, payments.PlanCategory); !ok {
		t.Fatal("SetupPaymentServices did not bond plans")
	}
	if _, ok := bond.Get[payments.RecordService](registry, payments.RecordCategory); !ok {
		t.Fatal("SetupPaymentServices did not bond paymentRecords")
	}

	// NonProdDefaultModel semantics.
	if got := defaultbonds.NonProdDefaultModel(map[string]string{"OPENAI_TEXT_MODEL": "custom-model", "NODE_ENV": "development"}, "OPENAI_TEXT_MODEL", "gpt-4o-mini"); got != "custom-model" {
		t.Fatalf("explicit env var did not win: %q", got)
	}
	if got := defaultbonds.NonProdDefaultModel(map[string]string{"NODE_ENV": "development"}, "OPENAI_TEXT_MODEL", "gpt-4o-mini"); got != "gpt-4o-mini" {
		t.Fatalf("non-prod cheap fallback missing: %q", got)
	}
	if got := defaultbonds.NonProdDefaultModel(map[string]string{"NODE_ENV": "production"}, "OPENAI_TEXT_MODEL", "gpt-4o-mini"); got != "" {
		t.Fatalf("production should defer to provider default, got %q", got)
	}

	// Ownership checks (owner_id and user_id) return 404/false on missing OR non-owner.
	if _, err := pool.Exec(ctx, `CREATE TABLE docs (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO docs (id, owner_id, user_id, title) VALUES ('doc-1', 'owner-1', 'user-1', 'Secret')`); err != nil {
		t.Fatal(err)
	}
	if row, ok := defaultbonds.RequireOwnership(ctx, store, "docs", "doc-1", "owner-1"); !ok || row["title"] != "Secret" {
		t.Fatalf("RequireOwnership rejected actual owner: ok=%v row=%v", ok, row)
	}
	if _, ok := defaultbonds.RequireOwnership(ctx, store, "docs", "doc-1", "other-user"); ok {
		t.Fatal("RequireOwnership allowed non-owner (IDOR)")
	}
	if _, ok := defaultbonds.RequireOwnership(ctx, store, "docs", "missing", "owner-1"); ok {
		t.Fatal("RequireOwnership allowed missing row")
	}
	if row, ok := defaultbonds.RequireUserOwnership(ctx, store, "docs", "doc-1", "user-1"); !ok || row["title"] != "Secret" {
		t.Fatalf("RequireUserOwnership rejected actual owner: ok=%v row=%v", ok, row)
	}
	if _, ok := defaultbonds.RequireUserOwnership(ctx, store, "docs", "doc-1", "owner-1"); ok {
		t.Fatal("RequireUserOwnership allowed mismatched user_id")
	}

	// RequireUser, RequireAuth, ValidationError, InternalError, param validators.
	authMW := defaultbonds.RequireAuth(func(r *http.Request) string { return r.Header.Get("X-User") })
	protected := authMW(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))

	rec := httptest.NewRecorder()
	protected.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/private", nil))
	if rec.Code != http.StatusUnauthorized || rec.Body.String() != `{"error":"Unauthorized"}` {
		t.Fatalf("RequireAuth anonymous mismatch: %d %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	authedReq := httptest.NewRequest(http.MethodGet, "/private", nil)
	authedReq.Header.Set("X-User", "u-1")
	protected.ServeHTTP(rec, authedReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("RequireAuth authenticated failed: %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	defaultbonds.ValidationError(rec, []string{"field required"})
	if rec.Code != http.StatusBadRequest || rec.Body.String() != `{"error":"Validation failed","issues":["field required"]}` {
		t.Fatalf("ValidationError mismatch: %d %s", rec.Code, rec.Body.String())
	}

	log := new(captureBondLogger)
	rec = httptest.NewRecorder()
	defaultbonds.InternalError(rec, httptest.NewRequest(http.MethodGet, "/err", nil), log, errors.New("db crashed"))
	if rec.Code != http.StatusInternalServerError || rec.Body.String() != `{"error":"Internal server error"}` || len(log.entries) != 1 || log.entries[0].level != logger.Error {
		t.Fatalf("InternalError mismatch: code=%d body=%s logs=%+v", rec.Code, rec.Body.String(), log.entries)
	}

	if _, issues := defaultbonds.ValidateIDParam(""); len(issues) == 0 {
		t.Fatal("ValidateIDParam accepted empty id")
	}
	if id, issues := defaultbonds.ValidateIDParam("abc"); len(issues) != 0 || id != "abc" {
		t.Fatalf("ValidateIDParam rejected valid id: %q %v", id, issues)
	}
	if _, issues := defaultbonds.ValidateUUIDParam("not-uuid"); len(issues) == 0 {
		t.Fatal("ValidateUUIDParam accepted non-UUID")
	}
	if id, issues := defaultbonds.ValidateUUIDParam("8b97c884-376c-4f9c-843d-1aa9a9fe36f3"); len(issues) != 0 || id != "8b97c884-376c-4f9c-843d-1aa9a9fe36f3" {
		t.Fatalf("ValidateUUIDParam rejected valid UUID: %q %v", id, issues)
	}

	// TrackAuthEvent middleware: 2xx tracks + logs info; 4xx logs warn without tracking.
	an := new(captureAnalytics)
	authLog := new(captureBondLogger)
	if err := analytics.SetProvider(registry, an); err != nil {
		t.Fatal(err)
	}
	if err := bond.Replace[logger.Logger](registry, logger.Category, authLog); err != nil {
		t.Fatal(err)
	}
	trackMW := defaultbonds.TrackAuthEvent(registry, "user.login", func(r *http.Request) string { return r.Header.Get("X-User") })

	rec = httptest.NewRecorder()
	reqOK := httptest.NewRequest(http.MethodPost, "/users/log-in", nil)
	reqOK.Header.Set("X-User", "u-9")
	trackMW(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })).ServeHTTP(rec, reqOK)

	rec = httptest.NewRecorder()
	trackMW(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusUnauthorized) })).ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/users/log-in", nil))

	if len(an.events) != 1 || an.events[0].Name != "user.login" || an.events[0].Properties["userId"] != "u-9" || an.events[0].Properties["method"] != http.MethodPost {
		t.Fatalf("TrackAuthEvent analytics mismatch: %+v", an.events)
	}
	if len(authLog.entries) != 2 || authLog.entries[0].level != logger.Info || authLog.entries[1].level != logger.Warn || !strings.Contains(authLog.entries[1].message, "failed") {
		t.Fatalf("TrackAuthEvent logs mismatch: %+v", authLog.entries)
	}
}

func TestPortableDefaultsFullContract(t *testing.T) {
	secret := strings.Repeat("go-portable-contract-", 2)

	// Empty SESSION_SECRET must fail, matching TS cookieParserFactory("").
	if _, err := defaultbonds.NewPortable(defaultbonds.PortableOptions{
		Env: map[string]string{"JWT_HMAC_SECRET": secret, "SESSION_SECRET": ""},
	}); err == nil {
		t.Fatal("empty SESSION_SECRET was accepted")
	}

	// No-DB mode wires all non-DB bonds cleanly and honors custom Email & RateLimit overrides.
	customEmail := new(capture.Provider)
	customLimiter, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	registry, err := defaultbonds.NewPortable(defaultbonds.PortableOptions{
		Env:       map[string]string{"JWT_HMAC_SECRET": secret, "APP_ORIGIN": "https://portable.example.test"},
		Email:     customEmail,
		RateLimit: customLimiter,
	})
	if err != nil {
		t.Fatalf("no-DB portable defaults failed: %v", err)
	}
	if _, ok := bond.Get[database.Pool](registry, database.Category); ok {
		t.Fatal("database should not be registered when Pool/Store omitted")
	}
	if _, ok := bond.Get[jwt.Provider](registry, jwt.Category); !ok {
		t.Fatal("missing jwt provider")
	}
	if _, ok := bond.Get[jwt.ClaimsProvider](registry, jwt.ClaimsCategory); !ok {
		t.Fatal("missing webcrypto claims provider")
	}
	if _, ok := bond.Get[password.Provider](registry, password.Category); !ok {
		t.Fatal("missing scrypt password provider")
	}
	if got, ok := bond.Get[emails.Transport](registry, emails.Category); !ok || got != customEmail {
		t.Fatal("custom Email transport was not used")
	}
	if got, ok := bond.Get[ratelimit.Provider](registry, ratelimit.Category); !ok || got != customLimiter {
		t.Fatal("custom RateLimit provider was not used")
	}

	// Verify factories work.
	jsonFactory, err := bond.Require[func(httpmiddleware.JSONBodyOptions) (defaulthttp.Middleware, error)](registry, httpmiddleware.JSONParserCategory)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := jsonFactory(httpmiddleware.JSONBodyOptions{MaxBytes: 1024}); err != nil {
		t.Fatalf("portable JSON parser factory failed: %v", err)
	}
	cookieFactory, err := bond.Require[func(httpmiddleware.CookieOptions) (func(http.Handler) http.Handler, error)](registry, httpmiddleware.CookieFactoryCategory)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cookieFactory(httpmiddleware.CookieOptions{}); err != nil {
		t.Fatalf("portable cookie parser factory failed: %v", err)
	}
	corsFactory, err := bond.Require[func(httpmiddleware.CORSOptions) (func(http.Handler) http.Handler, error)](registry, httpmiddleware.CORSFactoryCategory)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := corsFactory(httpmiddleware.CORSOptions{Origins: []string{"https://portable.example.test"}}); err != nil {
		t.Fatalf("portable CORS factory failed: %v", err)
	}

	// MountPortableAccountRoutes validation guards.
	if _, err := app.MountPortableAccountRoutes(t.Context(), nil, registry, app.Config{}); err == nil {
		t.Fatal("MountPortableAccountRoutes accepted nil router")
	}
	if _, err := app.MountPortableAccountRoutes(t.Context(), chi.NewRouter(), registry, app.Config{JWTSecret: "override"}); err == nil {
		t.Fatal("MountPortableAccountRoutes accepted direct JWTSecret override")
	}
	if _, err := app.MountPortableAccountRoutes(t.Context(), chi.NewRouter(), registry, app.Config{}); err == nil {
		t.Fatal("MountPortableAccountRoutes succeeded without bonded database")
	}
}
