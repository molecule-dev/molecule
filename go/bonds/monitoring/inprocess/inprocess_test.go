package inprocess

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/cache/redis"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/uptime/fetch"
	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/monitoring"
	"github.com/molecule-dev/molecule/go/core/uptime"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type testLogger struct {
	mu    sync.Mutex
	level []logger.Level
}

func (l *testLogger) Log(_ context.Context, level logger.Level, _ string, _ ...logger.Field) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.level = append(l.level, level)
}

func TestMonitoringSnapshotTransitionsAndTimeouts(t *testing.T) {
	logs := new(testLogger)
	p, err := New(Config{CheckTimeout: 80 * time.Millisecond, Logger: logs})
	if err != nil {
		t.Fatal(err)
	}
	if _, found := p.Latest(); found {
		t.Fatal("health snapshot existed before any checks")
	}
	var degraded atomic.Bool
	degraded.Store(true)
	for _, check := range []monitoring.Check{
		monitoring.Custom("go-service", "go-infra", func(context.Context) (monitoring.Result, error) {
			if degraded.Load() {
				return monitoring.Result{Status: monitoring.Degraded}, nil
			}
			return monitoring.Result{Status: monitoring.Operational}, nil
		}),
		monitoring.Custom("go-timeout", "go-infra", func(ctx context.Context) (monitoring.Result, error) {
			<-ctx.Done()
			return monitoring.Result{}, ctx.Err()
		}),
		monitoring.Custom("go-error", "go-infra", func(context.Context) (monitoring.Result, error) {
			return monitoring.Result{}, errors.New("go-fixture-private-error")
		}),
	} {
		if err := p.Register(check); err != nil {
			t.Fatal(err)
		}
	}
	first, err := p.RunAll(t.Context())
	if err != nil || len(first.Checks) != 3 || first.Status != monitoring.Down ||
		first.Checks["go-service"].Status != monitoring.Degraded || first.Checks["go-timeout"].LatencyMS < 70 ||
		!strings.Contains(first.Checks["go-timeout"].Message, "timed out") ||
		strings.Contains(first.Checks["go-error"].Message, "go-fixture-private-error") {
		t.Fatal("health run did not aggregate degradations, deadlines and private errors")
	}
	delete(first.Checks, "go-error")
	latest, _ := p.Latest()
	if len(latest.Checks) != 3 {
		t.Fatal("health snapshot exposed mutable state")
	}
	if _, err := p.RunAll(t.Context()); err != nil {
		t.Fatal(err)
	}
	degraded.Store(false)
	if !p.Deregister("go-timeout") || p.Deregister("go-timeout") {
		t.Fatal("deregister did not remove the check exactly once")
	}
	if err := p.Register(monitoring.Custom("go-error", "go-infra", func(context.Context) (monitoring.Result, error) {
		return monitoring.Result{Status: monitoring.Operational}, nil
	})); err != nil {
		t.Fatal(err)
	}
	if now, err := p.RunAll(t.Context()); err != nil || now.Status != monitoring.Operational || len(now.Checks) != 2 {
		t.Fatal("healthy replacement or recovery did not update the snapshot")
	}
	levels := map[logger.Level]int{}
	for _, level := range logs.level {
		levels[level]++
	}
	if levels[logger.Warn] != 3 || levels[logger.Debug] != 3 || levels[logger.Info] != 2 {
		t.Fatal("health transitions were not recorded at the correct severity")
	}
}

func TestMonitoringBoundsUncooperativeChecks(t *testing.T) {
	p, err := New(Config{CheckTimeout: 50 * time.Millisecond, MaxConcurrent: 1})
	if err != nil {
		t.Fatal(err)
	}
	unblock := make(chan struct{})
	defer close(unblock)
	var calls atomic.Int32
	if err := p.Register(monitoring.Custom("go-uncooperative", "go-fixture", func(context.Context) (monitoring.Result, error) {
		calls.Add(1)
		<-unblock
		return monitoring.Result{Status: monitoring.Operational}, nil
	})); err != nil {
		t.Fatal(err)
	}
	var runs sync.WaitGroup
	for range 6 {
		runs.Go(func() {
			result, err := p.RunAll(t.Context())
			if err != nil || result.Status != monitoring.Down {
				t.Error("a stuck check did not produce a bounded down result")
			}
		})
	}
	runs.Wait()
	if calls.Load() != 1 {
		t.Fatal("repeated polling leaked additional check callbacks")
	}
}

func TestMonitoringPostgreSQLAndRedisLive(t *testing.T) {
	if os.Getenv("REDIS_URL") == "" {
		t.Skip("local Redis fixture is unavailable")
	}
	db, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not connect to PostgreSQL fixture")
	}
	t.Cleanup(func() { _ = db.Close() })
	cached, err := redis.Open(t.Context(), redis.Config{URL: os.Getenv("REDIS_URL"), Namespace: "go-monitoring-" + uuid.New()})
	if err != nil {
		t.Fatal("could not connect to Redis fixture")
	}
	t.Cleanup(func() { _ = cached.Close() })
	registry := new(bond.Registry)
	if bond.Register[database.Pool](registry, database.Category, db) != nil || bond.Register[cache.Provider](registry, cache.Category, cached) != nil {
		t.Fatal("health fixtures did not register their bonds")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusAccepted)
	}))
	defer server.Close()
	check, err := monitoring.HTTP(fetch.New(fetch.Config{AllowPrivateTargets: true}), "go-http", "", uptime.Spec{URL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	p, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	for _, check := range []monitoring.Check{monitoring.Database(registry, "", ""), monitoring.Cache(registry, "", ""),
		monitoring.Bond(registry, cache.Category, "", ""), check} {
		if err := p.Register(check); err != nil {
			t.Fatal(err)
		}
	}
	result, err := p.RunAll(t.Context())
	if err != nil || result.Status != monitoring.Operational || len(result.Checks) != 4 {
		t.Fatal("one or more local service health checks did not pass")
	}
	registry.Remove(database.Category)
	result, err = p.RunAll(t.Context())
	if err != nil || result.Status != monitoring.Down || result.Checks["database"].Status != monitoring.Down {
		t.Fatal("missing database bond was reported healthy")
	}
}
