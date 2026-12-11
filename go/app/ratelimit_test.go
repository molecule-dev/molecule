package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/ratelimit/memory"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestSharedAccountRateLimiter(t *testing.T) {
	provider, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	newApp := func(fixture string) *Application {
		t.Helper()
		pool, err := sqlite.Open(t.Context(), filepath.Join(dir, fixture))
		if err != nil {
			t.Fatal("SQLite fixture could not open")
		}
		t.Cleanup(func() { _ = pool.Close() })
		config := Config{Database: pool, JWTSecret: strings.Repeat("a", 40), Resources: []Resource{ResourceUser}, RateLimiter: provider}
		app, err := New(t.Context(), config)
		if err != nil {
			t.Fatal(err)
		}
		active, err := bond.Require[ratelimit.Provider](app.Registry(), ratelimit.Category)
		if err != nil || active != provider {
			t.Fatal("custom account limiter was not registered")
		}
		return app
	}
	apps := []*Application{newApp("go-limit-first.sqlite"), newApp("go-limit-second.sqlite")}
	for i := range 11 {
		r := httptest.NewRequest(http.MethodPost, "/api/users", strings.NewReader("{}"))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Forwarded-For", fmt.Sprintf("198.51.100.%d", i+1))
		w := httptest.NewRecorder()
		apps[i%2].ServeHTTP(w, r)
		if i < 10 && w.Code == http.StatusTooManyRequests {
			t.Fatalf("signup limited request %d too early", i+1)
		}
		if i == 10 && (w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "60" ||
			w.Header().Get("RateLimit-Limit") != "10" || w.Header().Get("RateLimit-Remaining") != "0" || w.Header().Get("RateLimit-Reset") == "" ||
			!strings.Contains(w.Body.String(), "resource.error.rateLimited")) {
			t.Fatalf("the runtime did not enforce the same account limit across both apps: code=%d headers=%v body=%s", w.Code, w.Header(), w.Body.String())
		}
	}
}

func TestAuthRateLimitHeadersAndDualIPAccountBuckets(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	now := time.Date(2026, 12, 11, 15, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	// Invalid AuthRateLimits config is rejected at startup.
	badPool, err := sqlite.Open(ctx, filepath.Join(dir, "bad-limit.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := New(ctx, Config{
		Database:       badPool,
		JWTSecret:      strings.Repeat("b", 40),
		Resources:      []Resource{ResourceUser},
		AuthRateLimits: AuthRateLimitConfig{Login: AuthRateLimitPolicy{Max: -1}},
	}); err == nil {
		_ = badPool.Close()
		t.Fatal("negative AuthRateLimits max was accepted")
	}
	if _, err := New(ctx, Config{
		Database:       badPool,
		JWTSecret:      strings.Repeat("b", 40),
		Resources:      []Resource{ResourceUser},
		AuthRateLimits: AuthRateLimitConfig{Window: 500 * time.Microsecond},
	}); err == nil {
		_ = badPool.Close()
		t.Fatal("sub-millisecond AuthRateLimits window was accepted")
	}
	_ = badPool.Close()

	pool, err := sqlite.Open(ctx, filepath.Join(dir, "dual-buckets.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	application, err := New(ctx, Config{
		Database:  pool,
		JWTSecret: strings.Repeat("b", 40),
		Resources: []Resource{ResourceUser},
		Clock:     clock,
		AuthRateLimits: AuthRateLimitConfig{
			Window:    15 * time.Minute,
			Login:     AuthRateLimitPolicy{Max: 2, IPMax: 5},
			Password:  AuthRateLimitPolicy{Max: 2, IPMax: 5},
			TwoFactor: AuthRateLimitPolicy{Max: 2, IPMax: 5},
		},
	})
	if err != nil {
		_ = pool.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = application.Close() })

	callFrom := func(remoteAddr, method, path, token, body string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.RemoteAddr = remoteAddr
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		application.ServeHTTP(w, req)
		return w
	}

	// Sign up a test user and check RateLimit-* headers on signup.
	signupRes := callFrom("203.0.113.10:1234", http.MethodPost, "/api/users", "", `{"username":"victim","email":"victim@example.test","password":"StrongPassword123!"}`)
	if signupRes.Code != http.StatusCreated {
		t.Fatalf("signup failed: %d %s", signupRes.Code, signupRes.Body.String())
	}
	if signupRes.Header().Get("RateLimit-Limit") != "10" || signupRes.Header().Get("RateLimit-Remaining") != "9" {
		t.Fatalf("signup missing expected RateLimit-* headers: %v", signupRes.Header())
	}
	wantReset := strconv.FormatInt(now.Add(15*time.Minute).Unix(), 10)
	if signupRes.Header().Get("RateLimit-Reset") != wantReset {
		t.Fatalf("signup RateLimit-Reset=%q want %q", signupRes.Header().Get("RateLimit-Reset"), wantReset)
	}
	var signupBody struct {
		AccessToken string `json:"accessToken"`
		User        struct {
			ID string `json:"id"`
		} `json:"user"`
	}
	if err := json.Unmarshal(signupRes.Body.Bytes(), &signupBody); err != nil {
		t.Fatal(err)
	}

	// 1. Distributed login attack against ONE account across rotating IPs trips the per-account bucket (Max: 2).
	for i := range 3 {
		w := callFrom(fmt.Sprintf("198.51.100.%d:4000", i+1), http.MethodPost, "/api/users/log-in", "", `{"username":"VICTIM","password":"wrong-password"}`)
		if i < 2 {
			if w.Code != http.StatusForbidden {
				t.Fatalf("attempt %d: expected 403, got %d %s", i+1, w.Code, w.Body.String())
			}
			// Tightest bucket is the per-account bucket (limit 2).
			if w.Header().Get("RateLimit-Limit") != "2" || w.Header().Get("RateLimit-Remaining") != strconv.Itoa(1-i) {
				t.Fatalf("attempt %d: unexpected tightest headers: %v", i+1, w.Header())
			}
		} else {
			if w.Code != http.StatusTooManyRequests || w.Header().Get("RateLimit-Limit") != "2" ||
				w.Header().Get("RateLimit-Remaining") != "0" || w.Header().Get("Retry-After") != "900" {
				t.Fatalf("3rd distributed login attempt should trip per-account limit: code=%d headers=%v body=%s", w.Code, w.Header(), w.Body.String())
			}
		}
	}

	// 2. Single IP password-spraying distinct accounts trips the per-IP bucket (IPMax: 5).
	const sprayIP = "198.51.100.99:5555"
	for i := range 6 {
		body := fmt.Sprintf(`{"username":"spray-user-%d","password":"wrong-password"}`, i)
		w := callFrom(sprayIP, http.MethodPost, "/api/users/log-in", "", body)
		if i < 5 && w.Code == http.StatusTooManyRequests {
			t.Fatalf("spray attempt %d tripped IP limit early", i+1)
		}
		if i == 5 && (w.Code != http.StatusTooManyRequests || w.Header().Get("RateLimit-Limit") != "5" || w.Header().Get("RateLimit-Remaining") != "0") {
			t.Fatalf("6th spray attempt from same IP should trip IPMax=5: code=%d headers=%v", w.Code, w.Header())
		}
	}

	// 3. PATCH /users/{id} without "email" does NOT consume credential-change quota; with "email" DOES.
	userPath := "/api/users/" + signupBody.User.ID
	for i := range 4 {
		w := callFrom("203.0.113.50:1111", http.MethodPatch, userPath, signupBody.AccessToken, fmt.Sprintf(`{"name":"Name %d"}`, i))
		if w.Code != http.StatusOK {
			t.Fatalf("non-email profile update %d was unexpectedly throttled: %d %s", i+1, w.Code, w.Body.String())
		}
	}
	// Email changes share the "password" credential-change bucket (Max: 2) across rotating IPs.
	for i := range 3 {
		w := callFrom(fmt.Sprintf("203.0.113.%d:2222", 60+i), http.MethodPatch, userPath, signupBody.AccessToken, `{"email":"new@example.test","currentPassword":"wrong"}`)
		if i < 2 && w.Code != http.StatusForbidden {
			t.Fatalf("email change attempt %d: expected 403, got %d %s", i+1, w.Code, w.Body.String())
		}
		if i == 2 && (w.Code != http.StatusTooManyRequests || w.Header().Get("RateLimit-Limit") != "2" || w.Header().Get("RateLimit-Remaining") != "0") {
			t.Fatalf("3rd email change across rotating IPs should trip account bucket: code=%d headers=%v", w.Code, w.Header())
		}
	}

	// 4. POST /users/{id}/verify-two-factor enforces TwoFactor per-account bucket (Max: 2) across rotating IPs.
	totpPath := userPath + "/verify-two-factor"
	for i := range 3 {
		w := callFrom(fmt.Sprintf("203.0.113.%d:3333", 80+i), http.MethodPost, totpPath, signupBody.AccessToken, `{"action":"setup"}`)
		if i < 2 && w.Code != http.StatusOK {
			t.Fatalf("2FA attempt %d: expected 200, got %d %s", i+1, w.Code, w.Body.String())
		}
		if i == 2 && (w.Code != http.StatusTooManyRequests || w.Header().Get("RateLimit-Limit") != "2" || w.Header().Get("RateLimit-Remaining") != "0") {
			t.Fatalf("3rd 2FA attempt across rotating IPs should trip per-account limit: code=%d headers=%v", w.Code, w.Header())
		}
	}
}
