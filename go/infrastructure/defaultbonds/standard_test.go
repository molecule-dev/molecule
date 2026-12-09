package defaultbonds_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/errortracking"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/twofactor"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaultbonds"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func TestStandardBondsServeSQLiteAndExpressCompatibleMiddleware(t *testing.T) {
	ctx := t.Context()
	pool, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "go-standard-bonds.sqlite"))
	if err != nil {
		t.Fatal("could not open the SQLite fixture")
	}
	t.Cleanup(func() { pool.Close() })
	key, cookie := rand.Text()+rand.Text(), rand.Text()+rand.Text()
	values := map[string]string{"JWT_SECRET": key, "SESSION_SECRET": cookie}
	const origin = "https://go-client.example"
	options := defaultbonds.StandardOptions{SecretValues: values, Database: pool, EnableMailgun: true, AllowLocalMail: true,
		Env: map[string]string{"CORS_ORIGINS": origin}}
	registry, err := defaultbonds.NewStandard(options)
	if err != nil {
		t.Fatal(err)
	}
	if configured, ok := bond.Get[database.Pool](registry, database.Category); !ok || configured != pool || configured.Ping(ctx) != nil {
		t.Fatal("the standard registry did not wire the live pool")
	}
	if _, ok := bond.Get[database.DataStore](registry, database.StoreCategory); !ok {
		t.Fatal("the paired native store was not wired")
	}
	values["JWT_SECRET"] = "go-altered"
	reader, err := bond.Require[secrets.Provider](registry, secrets.Category)
	if err != nil {
		t.Fatal(err)
	}
	if value, found, err := reader.Get(ctx, "JWT_SECRET"); err != nil || !found || value != key {
		t.Fatal("the scoped secret reader changed when the caller map changed")
	}
	tokens, err := bond.Require[jwt.Provider](registry, jwt.Category)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	token, err := tokens.Sign(jwt.Claims{UserID: "go-user", DeviceID: "go-device", IssuedAt: now, ExpiresAt: now.Add(time.Hour)})
	if err != nil {
		t.Fatal("could not issue a native device session")
	}
	if claims, err := tokens.Verify(token, now); err != nil || claims.UserID != "go-user" || claims.DeviceID != "go-device" {
		t.Fatal("the registered session bond could not verify its own token")
	}
	if _, ok := bond.Get[password.Provider](registry, password.Category); !ok {
		t.Fatal("the standard bcrypt bond is absent")
	}
	if _, ok := bond.Get[twofactor.Provider](registry, twofactor.Category); !ok {
		t.Fatal("the standard TOTP bond is absent")
	}
	transport, err := bond.Require[*capture.Provider](registry, emails.Category)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := transport.SendMail(ctx, emails.Message{To: []mail.Address{{Address: "go-capture@example.test"}}, Subject: "go-local"}); err != nil || len(transport.Messages()) != 1 {
		t.Fatal("explicit local email capture did not record the fixture")
	}
	handler, err := defaulthttp.New(ctx, defaulthttp.Options{Registry: registry, Production: true,
		Mount: func(_ context.Context, router chi.Router) error {
			router.Post("/go-test", func(w http.ResponseWriter, r *http.Request) {
				value := httpmiddleware.ParsedBody(r).Value
				incoming := httpmiddleware.IncomingCookies(r)
				httpmiddleware.WriteJSON(w, 200, map[string]any{"body": value, "session": incoming.Signed["go-session"]})
			})
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	defer server.Close()
	signed, err := httpmiddleware.SignCookie("go-session-token", cookie)
	if err != nil {
		t.Fatal(err)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+"/api/go-test", strings.NewReader(`{"goFixture":true}`))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", origin)
	request.AddCookie(&http.Cookie{Name: "go-session", Value: url.QueryEscape(signed)})
	response, err := server.Client().Do(request)
	if err != nil {
		t.Fatal("the native HTTP server did not respond")
	}
	defer response.Body.Close()
	var out struct {
		Body    map[string]bool `json:"body"`
		Session string          `json:"session"`
	}
	if response.StatusCode != 200 || response.Header.Get("Access-Control-Allow-Origin") != origin ||
		response.Header.Get("Access-Control-Expose-Headers") != "authorization, set-authorization" ||
		response.Header.Get("Strict-Transport-Security") == "" || json.NewDecoder(response.Body).Decode(&out) != nil ||
		!out.Body["goFixture"] || out.Session != "go-session-token" {
		t.Fatal("the live native route did not receive the Express-compatible middleware results")
	}
	for _, entry := range []struct{ origin, allowed string }{
		{origin, origin}, {"capacitor://localhost", "capacitor://localhost"}, {"http://localhost:4173", ""}, {"https://go-untrusted.example", ""},
	} {
		preflight, err := http.NewRequestWithContext(ctx, http.MethodOptions, server.URL+"/api/go-test", nil)
		if err != nil {
			t.Fatal(err)
		}
		preflight.Header.Set("Origin", entry.origin)
		preflight.Header.Set("Access-Control-Request-Method", http.MethodPost)
		preflight.Header.Set("Access-Control-Request-Headers", "Content-Type")
		result, err := server.Client().Do(preflight)
		if err != nil {
			t.Fatal("the live native server did not respond to preflight")
		}
		result.Body.Close()
		if result.StatusCode != http.StatusNoContent || result.Header.Get("Access-Control-Allow-Origin") != entry.allowed ||
			result.Header.Get("Access-Control-Allow-Headers") != "Content-Type" {
			t.Fatal("the live server did not honor the production origin policy")
		}
	}
}

func TestStandardBondsRequireExplicitMailFallback(t *testing.T) {
	options := defaultbonds.StandardOptions{SecretValues: map[string]string{"JWT_SECRET": rand.Text() + rand.Text()}, EnableMailgun: true}
	if _, err := defaultbonds.NewStandard(options); err == nil || !strings.Contains(err.Error(), "MAILGUN_API_KEY") {
		t.Fatal("missing production Mailgun credentials silently installed local capture")
	}
	options.AllowLocalMail = true
	options.Env = map[string]string{"MAILGUN_DOMAIN": "go-sample.example"}
	if _, err := defaultbonds.NewStandard(options); err == nil {
		t.Fatal("partial Mailgun configuration silently installed local capture")
	}
}

type fixtureTaggedFailure struct{ status int }

func (*fixtureTaggedFailure) Error() string    { return "Go fixture configuration required" }
func (*fixtureTaggedFailure) ErrorKey() string { return "config.notConfigured" }
func (failure *fixtureTaggedFailure) StatusCode() int {
	return failure.status
}

type standardFailureFixture struct {
	level logger.Level
	text  string
}

type standardTrackingFixture struct{ failures chan errortracking.Context }

func (tracker standardTrackingFixture) CaptureException(_ context.Context, failure any, metadata errortracking.Context) string {
	metadata.Extra = map[string]any{"failure": fmt.Sprint(failure)}
	tracker.failures <- metadata
	panic("go simulated error tracker failure")
}

func (standardTrackingFixture) CaptureMessage(context.Context, string, errortracking.Level, errortracking.Context) string {
	return ""
}

type standardLoggerFixture chan standardFailureFixture

func (log standardLoggerFixture) Log(_ context.Context, level logger.Level, message string, fields ...logger.Field) {
	log <- standardFailureFixture{level, fmt.Sprint(message, " ", fields)}
}

func TestStandardBondsRespondToTaggedAndAuthorizationErrors(t *testing.T) {
	registry, err := defaultbonds.NewStandard(defaultbonds.StandardOptions{
		SecretValues: map[string]string{"JWT_SECRET": rand.Text() + rand.Text()},
	})
	if err != nil {
		t.Fatal(err)
	}
	logs := make(standardLoggerFixture, 8)
	tracker := standardTrackingFixture{make(chan errortracking.Context, 8)}
	if err := errors.Join(bond.Register[logger.Logger](registry, logger.Category, logs), errortracking.SetProvider(registry, tracker)); err != nil {
		t.Fatal(err)
	}
	var nilFailure *fixtureTaggedFailure
	fixtures := []struct {
		path    string
		failure any
		status  int
		body    string
	}{
		{"/go-unauthorized", "Unauthorized", http.StatusUnauthorized, "Unauthorized"},
		{"/go-translated-unauthorized", "Unauthorized.", http.StatusUnauthorized, "Unauthorized."},
		{"/go-missing-config", fmt.Errorf("go-private wrapper: %w", &fixtureTaggedFailure{http.StatusServiceUnavailable}),
			http.StatusServiceUnavailable, `{"error":"Go fixture configuration required","errorKey":"config.notConfigured"}`},
		{"/go-invalid-status", &fixtureTaggedFailure{http.StatusOK}, http.StatusInternalServerError, `{"error":"Internal Server Error"}`},
		{"/go-absent-tag", nilFailure, http.StatusInternalServerError, `{"error":"Internal Server Error"}`},
		{"/go-internal-failure", errors.New("go-internal fixture details"), http.StatusInternalServerError, `{"error":"Internal Server Error"}`},
	}
	handler, err := defaulthttp.New(t.Context(), defaulthttp.Options{Registry: registry,
		Mount: func(_ context.Context, router chi.Router) error {
			for _, fixture := range fixtures {
				router.Get(fixture.path, func(w http.ResponseWriter, _ *http.Request) {
					w.Header().Set("Set-Cookie", "go-unsent=discarded")
					panic(fixture.failure)
				})
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	for _, fixture := range fixtures {
		t.Run(fixture.path[1:], func(t *testing.T) {
			response, err := server.Client().Get(server.URL + "/api" + fixture.path + "?token=go-private-query-value")
			if err != nil {
				t.Fatal("the live server closed the error response")
			}
			defer response.Body.Close()
			body, err := io.ReadAll(io.LimitReader(response.Body, 1024))
			if err != nil || response.StatusCode != fixture.status || string(body) != fixture.body || response.Header.Get("Set-Cookie") != "" {
				t.Fatalf("the error response did not match its public contract, status %d", response.StatusCode)
			}
		})
	}
	server.Close()
	close(logs)
	close(tracker.failures)
	var warnings, errorsReported, tracked int
	for entry := range logs {
		if strings.Contains(entry.text, "go-private") || strings.Contains(entry.text, "go-internal fixture details") {
			t.Fatal("middleware logged private request or failure data")
		}
		switch entry.level {
		case logger.Warn:
			warnings++
		case logger.Error:
			errorsReported++
		}
	}
	for entry := range tracker.failures {
		tracked++
		if entry.Request == nil || entry.Request.Method != http.MethodGet || !strings.HasPrefix(entry.Request.URL, "/api/go-") ||
			strings.Contains(entry.Request.URL, "?") || strings.Contains(fmt.Sprint(entry.Extra["failure"]), "go-internal fixture details") {
			t.Fatal("middleware sent private request or failure data to the error tracker")
		}
	}
	if warnings != 1 || errorsReported != 3 || tracked != 3 {
		t.Fatalf("server telemetry recorded %d warnings, %d errors and %d tracked failures", warnings, errorsReported, tracked)
	}
}
