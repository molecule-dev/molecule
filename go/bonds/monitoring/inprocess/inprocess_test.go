package inprocess

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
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
	if levels[logger.Warn] != 3 || levels[logger.Debug] != 6 || levels[logger.Info] != 2 {
		t.Fatal("health transitions were not recorded at the correct severity")
	}
}

func TestMonitoringDefaultRegistrationAndEmptySnapshots(t *testing.T) {
	provider, err := New(Config{})
	if err != nil || provider.limits.CheckTimeout != 10*time.Second {
		t.Fatal("monitoring provider did not give checks the expected default deadline")
	}
	if names := provider.Registered(); names == nil || len(names) != 0 {
		t.Fatal("unconfigured registry did not return an empty names list")
	}
	empty, err := provider.RunAll(t.Context())
	if err != nil || empty.Status != monitoring.Operational || empty.Checks == nil || len(empty.Checks) != 0 {
		t.Fatal("empty monitor did not produce an operational empty snapshot")
	}
	if _, err := time.Parse(time.RFC3339, empty.Timestamp); err != nil {
		t.Fatal("snapshot timestamp did not use ISO 8601")
	}
	check := func(name string, status monitoring.Status) monitoring.Check {
		return monitoring.Custom(name, "", func(context.Context) (monitoring.Result, error) {
			return monitoring.Result{Status: status}, nil
		})
	}
	for _, input := range []monitoring.Check{check("go-a", monitoring.Down), check("go-b", monitoring.Operational), check("go-a", monitoring.Degraded)} {
		if err := provider.Register(input); err != nil {
			t.Fatal("valid monitor check did not register")
		}
	}
	if names := provider.Registered(); !slices.Equal(names, []string{"go-a", "go-b"}) {
		t.Fatal("replacing a check changed the insertion order or duplicated its name")
	}
	result, err := provider.RunAll(t.Context())
	if err != nil || result.Status != monitoring.Degraded || result.Checks["go-a"].Status != monitoring.Degraded ||
		result.Checks["go-b"].Category != "custom" {
		t.Fatal("monitor lost the replacement status, aggregated verdict or custom category")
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
	if _, err := monitoring.RunAll(t.Context(), registry); !errors.Is(err, monitoring.ErrUnbonded) {
		t.Fatal("a monitoring request accepted an unconfigured application")
	}
	if err := monitoring.SetProvider(registry, p); err != nil || !monitoring.HasProvider(registry) || monitoring.HasProvider(new(bond.Registry)) {
		t.Fatal("monitoring provider was unavailable or shared by independent applications")
	}
	if _, exists, err := monitoring.GetLatest(registry); err != nil || exists {
		t.Fatal("an unrun monitor reported a snapshot")
	}
	for _, check := range []monitoring.Check{monitoring.Database(registry, "", ""), monitoring.Cache(registry, "", ""),
		monitoring.Bond(registry, cache.Category, "", ""), check} {
		if err := p.Register(check); err != nil {
			t.Fatal(err)
		}
	}
	result, err := monitoring.RunAll(t.Context(), registry)
	if err != nil || result.Status != monitoring.Operational || len(result.Checks) != 4 {
		t.Fatal("one or more local service health checks did not pass")
	}
	if latest, exists, err := monitoring.GetLatest(registry); err != nil || !exists || latest.Timestamp != result.Timestamp || len(latest.Checks) != 4 {
		t.Fatal("the scoped monitor did not publish its completed snapshot")
	}
	registry.Remove(database.Category)
	result, err = monitoring.RunAll(t.Context(), registry)
	if err != nil || result.Status != monitoring.Down || result.Checks["database"].Status != monitoring.Down {
		t.Fatal("missing database bond was reported healthy")
	}
}

func TestMonitoringHTTPCheckContract(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Error("dependency check did not use GET")
		}
		w.WriteHeader(http.StatusNotModified)
	}))
	defer server.Close()
	provider := fetch.New(fetch.Config{AllowPrivateTargets: true})
	target, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal("invalid dependency fixture URL")
	}
	check, err := monitoring.HTTP(provider, "", "", uptime.Spec{URL: server.URL})
	if err != nil || check.Name != target.Hostname() || check.Category != "external" {
		t.Fatal("health check did not use the endpoint host and external category")
	}
	result, err := check.Run(t.Context())
	if err != nil || result.Status != monitoring.Down || result.Message != "HTTP 304 response." || result.LatencyMS == nil {
		t.Fatal("non-2xx response received a successful default dependency check")
	}
	status := http.StatusNotModified
	check, err = monitoring.HTTP(provider, "go-custom-http", "go-checks", uptime.Spec{URL: server.URL, ExpectStatus: &status})
	if err != nil || check.Name != "go-custom-http" || check.Category != "go-checks" {
		t.Fatal("health check customization was lost")
	}
	result, err = check.Run(t.Context())
	if err != nil || result.Status != monitoring.Operational || result.Message != "" {
		t.Fatal("explicit expected HTTP status did not take precedence")
	}
	missing, err := monitoring.Bond(new(bond.Registry), "go-unavailable", "", "").Run(t.Context())
	if err != nil || missing.Status != monitoring.Down || missing.Message != "Bond 'go-unavailable' is not registered." {
		t.Fatal("missing bond did not receive the canonical health result")
	}
}
