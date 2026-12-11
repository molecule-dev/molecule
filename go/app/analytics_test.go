package app

import (
	"context"
	"encoding/base32"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	requestanalytics "github.com/molecule-dev/molecule/go/middleware/analytics"
)

type capturedAnalytics struct {
	events chan analytics.Event
}

func (c *capturedAnalytics) Track(_ context.Context, event analytics.Event) error {
	c.events <- event
	return nil
}
func (*capturedAnalytics) Identify(context.Context, analytics.User) error { return nil }
func (*capturedAnalytics) Page(context.Context, analytics.PageView) error { return nil }

func TestUserEventsDrainToConfiguredAnalytics(t *testing.T) {
	for _, fixture := range []struct {
		name string
		open func(*testing.T) (database.Pool, error)
	}{
		{"SQLite", func(t *testing.T) (database.Pool, error) {
			return sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-user-analytics.sqlite"))
		}},
		{"PostgreSQL", func(t *testing.T) (database.Pool, error) {
			return postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
		}},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			pool, err := fixture.open(t)
			if err != nil {
				t.Fatal("could not open the isolated account analytics database")
			}
			captured := &capturedAnalytics{events: make(chan analytics.Event, 24)}
			outbox := new(capture.Provider)
			now := time.Unix(1_750_000_001, 0).UTC()
			f := newResourceFixture(t, Config{
				Database: pool, Resources: []Resource{ResourceUser}, Analytics: captured,
				Emails: outbox, EmailFrom: mail.Address{Address: "go-analytics@example.test"}, PasswordResetOrigin: "https://example.test",
				Clock: func() time.Time { return now },
			})
			t.Cleanup(func() { _ = f.runtime.Close() })
			token, user := f.signup("go-user-analytics")
			path := "/api/users/" + user
			f.call(403, http.MethodPost, "/api/users/log-in", "", `{"username":"go-user-analytics","password":"go-incorrect-password"}`)
			f.call(200, http.MethodPatch, path, token, `{"name":"Go Analytics Fixture","bio":"go-private-profile-content","email":"go-user-analytics@example.test","currentPassword":"go-fixture-passphrase"}`)
			totpPath := path + "/verify-two-factor"
			response := f.call(200, http.MethodPost, totpPath, token, `{"action":"setup"}`)
			var setup struct{ Secret string }
			if err := json.Unmarshal(response.Body.Bytes(), &setup); err != nil {
				t.Fatal("could not initialize the account two-factor fixture")
			}
			secret, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(setup.Secret)
			if err != nil || len(secret) == 0 {
				t.Fatal("two-factor setup did not create a credential")
			}
			code := totpCode(secret, now.Unix()/30)
			f.call(200, http.MethodPost, totpPath, token, `{"action":"enable","token":"`+code+`"}`)
			const login = "/api/users/log-in"
			f.call(206, http.MethodPost, login, "", `{"username":"go-user-analytics","password":"go-fixture-passphrase"}`)
			f.call(403, http.MethodPost, login, "", `{"username":"go-user-analytics","password":"go-fixture-passphrase","twoFactorToken":"`+code+`"}`)
			now = now.Add(30 * time.Second)
			code = totpCode(secret, now.Unix()/30)
			f.call(200, http.MethodPost, totpPath, token, `{"action":"disable","token":"`+code+`"}`)
			f.call(200, http.MethodPatch, path+"/password", token, `{"currentPassword":"go-fixture-passphrase","newPassword":"go-changed-password"}`)
			f.call(200, http.MethodPost, login, "", `{"username":"go-user-analytics","password":"go-changed-password"}`)
			const forgot = "/api/users/forgot-password"
			f.call(200, http.MethodPost, forgot, "", `{"email":"go-absent@example.test"}`)
			resetPattern := regexp.MustCompile(`token=([a-f0-9]{64})`)
			readReset := func() string {
				t.Helper()
				f.call(200, http.MethodPost, forgot, "", `{"email":"go-user-analytics@example.test"}`)
				messages := outbox.Messages()
				if len(messages) != 1 {
					t.Fatal("password reset did not produce one isolated message")
				}
				parts := resetPattern.FindStringSubmatch(messages[0].Text)
				if len(parts) != 2 {
					t.Fatal("password reset did not issue a credential")
				}
				outbox.Clear()
				return parts[1]
			}
			reset := readReset()
			f.call(200, http.MethodPost, "/api/users/reset-password", "", `{"token":"`+reset+`","password":"go-reset-password"}`)
			reset = readReset()
			response = f.call(200, http.MethodPost, login, "", `{"username":"go-user-analytics","passwordResetToken":"`+reset+`"}`)
			var session struct{ AccessToken string }
			if err := json.Unmarshal(response.Body.Bytes(), &session); err != nil || session.AccessToken == "" {
				t.Fatal("the reset credential did not create a session")
			}
			f.call(200, http.MethodDelete, path, session.AccessToken, "")
			if err := f.runtime.Close(); err != nil {
				t.Fatal("the application did not drain account analytics")
			}
			want := []analytics.Event{
				{Name: "user.signup", UserID: user, Properties: analytics.Properties{"method": "password"}},
				{Name: "user.login_failed", Properties: analytics.Properties{"reason": "invalid_credentials"}},
				{Name: "user.profile_updated", UserID: user, Properties: analytics.Properties{"fields": []string{"name", "emailVerified", "email", "bio"}}},
				{Name: "user.two_factor_enabled", UserID: user},
				{Name: "user.two_factor_required", UserID: user},
				{Name: "user.two_factor_failed", UserID: user},
				{Name: "user.two_factor_disabled", UserID: user},
				{Name: "user.password_changed", UserID: user},
				{Name: "user.login", UserID: user, Properties: analytics.Properties{"method": "password"}},
				{Name: "user.password_reset_requested", UserID: user},
				{Name: "user.password_reset_completed", UserID: user},
				{Name: "user.password_reset_requested", UserID: user},
				{Name: "user.login", UserID: user, Properties: analytics.Properties{"method": "reset_token"}},
				{Name: "user.deleted", UserID: user},
			}
			if len(captured.events) != len(want) {
				t.Fatalf("analytics delivered %d account events, want %d", len(captured.events), len(want))
			}
			for _, expected := range want {
				if event := <-captured.events; !reflect.DeepEqual(event, expected) {
					t.Fatalf("account event did not match the public %s contract", expected.Name)
				}
			}
		})
	}
}

func TestAppAnalyticsBinding(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-analytics.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	// New leaves the pool owned by its caller when construction fails.
	t.Cleanup(func() { _ = pool.Close() })
	config := Config{Database: pool, JWTSecret: strings.Repeat("a", 40), Resources: []Resource{},
		AnalyticsMiddleware: &requestanalytics.Config{}}
	if _, err := New(t.Context(), config); err == nil {
		t.Fatal("an analytics middleware was accepted without a provider")
	}
	provider := &capturedAnalytics{events: make(chan analytics.Event, 2)}
	config.Analytics = provider
	runtime, err := New(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	active, err := bond.Require[analytics.Provider](runtime.Registry(), analytics.Category)
	if err != nil || active != provider {
		t.Fatal("configured analytics registry key did not resolve")
	}
	if err := analytics.Group(t.Context(), active, "go-fixture", nil); !errors.Is(err, analytics.ErrGroupUnsupported) {
		t.Fatal("optional group support unexpectedly resolved")
	}
	if err := analytics.Reset(t.Context(), active); err != nil {
		t.Fatal("missing optional reset was treated as an error")
	}
	runtime.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/health/live", nil))
	response := httptest.NewRecorder()
	runtime.ServeHTTP(response, httptest.NewRequest("GET", "/go-missing?private=fixture", nil))
	if err := runtime.Close(); err != nil {
		t.Fatal(err)
	}
	if response.Code != http.StatusNotFound || len(provider.events) != 1 {
		t.Fatal("application shutdown did not drain its request metrics")
	}
	event := <-provider.events
	if event.Properties["status"] != http.StatusNotFound || event.Properties["path"] == "/go-missing" {
		t.Fatal("unmatched path leaked or had an incorrect status")
	}
}

func TestAppAnalyticsKeepsShareBearerPathsPrivate(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-share-analytics.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	t.Cleanup(func() { _ = pool.Close() })
	provider := &capturedAnalytics{events: make(chan analytics.Event, 4)}
	runtime, err := New(t.Context(), Config{Database: pool, JWTSecret: strings.Repeat("a", 40), Resources: []Resource{ResourceUser, ResourceShare},
		Analytics: provider, AnalyticsMiddleware: &requestanalytics.Config{IncludeRequestPath: true}})
	if err != nil {
		t.Fatal("could not open the Share request analytics fixture")
	}
	const fixtureSlug = "go-private-share-fixture"
	routes := []struct{ request, reported string }{
		{shareLinkResolvePath + fixtureSlug, shareLinkResolvePath + "{slug}"},
		{"/api" + shareLinkResolvePath + fixtureSlug, "/api" + shareLinkResolvePath + "{slug}"},
		{shareLinkResolvePath + fixtureSlug + "/go-unmatched", ""},
		{"/go-raw-path", "/go-raw-path"},
	}
	for _, route := range routes {
		response := httptest.NewRecorder()
		runtime.ServeHTTP(response, httptest.NewRequest("GET", route.request, nil))
		if response.Code != http.StatusNotFound {
			t.Fatal("request analytics changed share resolution or the error status")
		}
	}
	if err := runtime.Close(); err != nil || len(provider.events) != len(routes) {
		t.Fatal("application shutdown did not drain the share request metrics")
	}
	for _, route := range routes {
		if event := <-provider.events; event.Properties["path"] != route.reported {
			t.Fatal("request analytics did not redact a bearer path or changed a normal path")
		}
	}
}
