package app

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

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
			!strings.Contains(w.Body.String(), "resource.error.rateLimited")) {
			t.Fatal("the runtime did not enforce the same account limit across both apps")
		}
	}
}
