package conformance_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/processlifecycle/nethttp"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

type lifecyclePool interface {
	database.Pool
	RegisterLifecycle(*processlifecycle.Bindings) (func(), error)
}

func TestDatabaseBondLifecycle(t *testing.T) {
	for _, test := range []struct {
		name string
		open func(*testing.T) (lifecyclePool, error)
	}{
		{"SQLite", func(t *testing.T) (lifecyclePool, error) {
			t.Setenv("SQLITE_PATH", filepath.Join(t.TempDir(), "data", "go-lifecycle.sqlite"))
			return sqlite.OpenFromEnvironment(t.Context())
		}},
		{"PostgreSQL", func(t *testing.T) (lifecyclePool, error) {
			t.Setenv("DATABASE_URL", dbtest.PostgreSQLURL(t))
			t.Setenv("DATABASE_POOL_MAX", "2")
			return postgresql.OpenFromEnvironment(t.Context())
		}},
		{"PGlite", func(t *testing.T) (lifecyclePool, error) { return dbtest.PGlite(t, nil) }},
	} {
		t.Run(test.name, func(t *testing.T) {
			p, err := test.open(t)
			if err != nil {
				t.Fatal("could not open the configured database")
			}
			defer p.Close()
			bindings := processlifecycle.NewBindings(nil)
			remove, err := p.RegisterLifecycle(bindings)
			if err != nil {
				t.Fatal(err)
			}
			defer remove()
			provider, err := nethttp.New(nethttp.Config{ConsecutiveProbes: 1})
			if err != nil {
				t.Fatal(err)
			}
			if err := bindings.SetProvider(provider); err != nil {
				t.Fatal(err)
			}
			provider.MarkReady()
			if _, err := provider.RunWarmup(t.Context()); err != nil {
				t.Fatal(err)
			}
			handler := nethttp.Handler(provider, http.NotFoundHandler(), nethttp.HTTPOptions{})
			assertReadiness(t, handler, http.StatusOK, true)
			assertOrderedShutdown(t, provider, p)
			if err := p.Ping(t.Context()); err == nil {
				t.Fatal("database was available after the shutdown hook completed")
			}
			protectTraffic := processlifecycle.NewBindings(nil)
			if _, err := p.RegisterLifecycle(protectTraffic); err != nil {
				t.Fatal(err)
			}
			fresh, err := nethttp.New(nethttp.Config{ConsecutiveProbes: 1})
			if err != nil {
				t.Fatal(err)
			}
			if err := protectTraffic.SetProvider(fresh); err != nil {
				t.Fatal(err)
			}
			fresh.MarkReady()
			if _, err := fresh.RunWarmup(t.Context()); err != nil {
				t.Fatal(err)
			}
			assertReadiness(t, nethttp.Handler(fresh, http.NotFoundHandler(), nethttp.HTTPOptions{}), http.StatusServiceUnavailable, false)
		})
	}
}

func assertReadiness(t *testing.T, handler http.Handler, status int, healthy bool) {
	t.Helper()
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/health/ready", nil))
	var report processlifecycle.ReadinessReport
	if response.Code != status || json.Unmarshal(response.Body.Bytes(), &report) != nil || len(report.Checks) != 1 {
		t.Fatalf("unexpected readiness status or report shape: %d", response.Code)
	}
	if check := report.Checks[0]; check.Name != "database" || !check.Critical || check.OK != healthy || check.Detail != "" {
		t.Fatal("incorrect or unsanitized database readiness check")
	}
}

func assertOrderedShutdown(t *testing.T, provider *nethttp.Provider, pool database.Pool) {
	t.Helper()
	if _, err := provider.RegisterShutdownHook(processlifecycle.ShutdownHook{
		Name: "dependent-service", Order: 39, Run: pool.Ping,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.RegisterShutdownHook(processlifecycle.ShutdownHook{
		Name: "release-after-database", Order: 41, Run: func(ctx context.Context) error {
			if err := pool.Ping(ctx); err == nil {
				return errors.New("database was still open")
			}
			return nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	shutdown, err := provider.RunShutdownHooks(t.Context(), "conformance complete")
	if err != nil || len(shutdown.Hooks) != 3 || shutdown.Hooks[1].Name != "database-pool" {
		t.Fatal("database shutdown hook did not run in order")
	}
	for _, hook := range shutdown.Hooks {
		if !hook.OK {
			t.Errorf("shutdown hook %q failed", hook.Name)
		}
	}
}
