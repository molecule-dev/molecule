package motherduck

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"

	"github.com/molecule-dev/molecule/go/bonds/database/duckdb"
	"github.com/molecule-dev/molecule/go/bonds/processlifecycle/nethttp"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestMotherDuckJSONDoesNotExposeConnectionCredentials(t *testing.T) {
	const fixture = "go-motherduck-private-fixture"
	const url = "md:go-fixture?session_name=" + fixture
	for _, config := range []any{
		Config{ConnectionString: url, Token: fixture, Settings: map[string]string{"session_name": fixture}},
		duckdb.MotherDuckConfig{ConnectionString: url, Token: fixture, Settings: map[string]string{"session_name": fixture}},
	} {
		body, err := json.Marshal(config)
		if err != nil || strings.Contains(string(body), fixture) || strings.Contains(fmt.Sprintf("%+v %#v", config, config), fixture) {
			t.Fatal("a MotherDuck configuration did not safely format")
		}
	}
}

func TestMotherDuckSettingsAndMissingToken(t *testing.T) {
	const fallback = "go-fallback-fixture"
	const preferred = "go-preferred-fixture"
	t.Setenv("MOTHERDUCK_DATABASE", "")
	t.Setenv(DefaultTokenEnv, "")
	t.Setenv("motherduck_token", "")
	var missing *secrets.ConfigError
	if _, err := Open(t.Context(), Config{}); !errors.Is(err, duckdb.ErrConfig) || !errors.As(err, &missing) ||
		missing.StatusCode() != 503 || missing.ErrorKey() != "config.notConfigured" {
		t.Fatalf("missing MotherDuck API key was not blocked locally: %v", err)
	}
	t.Run("published_provider", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_MOTHERDUCK_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the published TypeScript MotherDuck provider")
		}
		if !filepath.IsAbs(fixture) {
			t.Fatal("configure an absolute path for the published MotherDuck provider")
		}
		definitions, err := json.Marshal(SecretDefinitions())
		if err != nil {
			t.Fatal(err)
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedMotherDuckConfiguration)
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_MOTHERDUCK_DEFINITIONS=" + string(definitions),
			"GO_MOTHERDUCK_CONFIGURATION_ERROR=" + missing.Error()}
		if err := command.Run(); err != nil {
			t.Fatal("the published MotherDuck provider returned different settings or missing-credential behavior")
		}
	})
	t.Setenv("motherduck_token", fallback)
	p, err := resolve(Config{})
	if err != nil || p.Token != fallback || p.ConnectionString != DefaultConnectionString {
		t.Fatalf("MotherDuck defaults did not use the driver's documented environment alias: %v", err)
	}
	t.Setenv("MOTHERDUCK_DATABASE", "md:go-fixture-database")
	t.Setenv("GO_MOTHERDUCK_FIXTURE", preferred)
	p, err = resolve(Config{TokenEnv: "GO_MOTHERDUCK_FIXTURE"})
	if err != nil || p.Token != preferred || p.ConnectionString != "md:go-fixture-database" ||
		strings.Contains(fmt.Sprintf("%#v", p), preferred) {
		t.Fatalf("MotherDuck configuration precedence or redaction failed: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := Open(ctx, Config{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled open reached the MotherDuck extension: %v", err)
	}
}

const publishedMotherDuckConfiguration = `
import assert from 'node:assert/strict';
import {createPool,databaseMotherduckSecretDefinitions} from '@molecule/api-database-motherduck';
assert.deepEqual(databaseMotherduckSecretDefinitions,JSON.parse(process.env.GO_MOTHERDUCK_DEFINITIONS));
const pool=createPool();
try {
  await assert.rejects(pool.query('SELECT 1'), error => error.statusCode === 503 &&
    error.errorKey === 'config.notConfigured' && error.message === process.env.GO_MOTHERDUCK_CONFIGURATION_ERROR);
} finally {
  await pool.end();
}
`

func TestMotherDuckCapabilitiesAndHelpers(t *testing.T) {
	caps := SQLCapabilities()
	if caps[database.ForeignKeyAction].Support != database.SQLUnsupported ||
		caps[database.PartialIndex].Support != database.SQLTranslated ||
		caps[database.UniquePartialIndex].Support != database.SQLTranslated {
		t.Fatalf("unexpected MotherDuck SQL capabilities: %+v", caps)
	}
	for feature, capability := range caps {
		if capability.Note == "" {
			t.Errorf("MotherDuck capability %q omitted its explanation note", feature)
		}
	}
	if !reflect.DeepEqual((&Pool{}).SQLCapabilities(), caps) {
		t.Fatal("pool SQLCapabilities diverged from package SQLCapabilities")
	}

	t.Setenv("MOTHERDUCK_DATABASE", "")
	if got := ChooseConnectionString(Config{}); got != DefaultConnectionString {
		t.Fatalf("default connection string = %q, want %q", got, DefaultConnectionString)
	}
	t.Setenv("MOTHERDUCK_DATABASE", "md:from_env")
	if got := ChooseConnectionString(Config{}); got != "md:from_env" {
		t.Fatalf("env connection string = %q, want md:from_env", got)
	}
	if got := ChooseConnectionString(Config{ConnectionString: "md:explicit?session_name=s"}); got != "md:explicit?session_name=s" {
		t.Fatalf("explicit connection string = %q", got)
	}

	t.Setenv(DefaultTokenEnv, "")
	t.Setenv("motherduck_token", "tok-lower")
	t.Setenv("GO_MOTHERDUCK_ALT_TOKEN", "tok-alt")
	if tok, ok := ResolveToken(Config{}); ok || tok != "" {
		t.Fatalf("ResolveToken must leave lowercase motherduck_token to fallback: %q %t", tok, ok)
	}
	if tok, ok := ResolveToken(Config{TokenEnv: "GO_MOTHERDUCK_ALT_TOKEN"}); !ok || tok != "tok-alt" {
		t.Fatalf("ResolveToken did not honor TokenEnv: %q %t", tok, ok)
	}
	t.Setenv(DefaultTokenEnv, "tok-default")
	if tok, ok := ResolveToken(Config{}); !ok || tok != "tok-default" {
		t.Fatalf("ResolveToken did not read default env var: %q %t", tok, ok)
	}
	if tok, ok := ResolveToken(Config{Token: "tok-explicit"}); !ok || tok != "tok-explicit" {
		t.Fatalf("ResolveToken did not prefer explicit token: %q %t", tok, ok)
	}

	const marker = "go-motherduck-pool-secret-marker"
	lazy := New(Config{ConnectionString: "md:go-redacted", Token: marker, Settings: map[string]string{"session_name": marker}})
	body, err := json.Marshal(lazy)
	if err != nil || strings.Contains(string(body), marker) || strings.Contains(fmt.Sprintf("%v %+v %#v", lazy, lazy, lazy), marker) {
		t.Fatal("MotherDuck lazy pool exposed credentials when formatted or marshaled")
	}
}

func TestMotherDuckLazyPoolLifecycleAndTransactions(t *testing.T) {
	ctx := t.Context()
	t.Setenv("MOTHERDUCK_DATABASE", "")
	t.Setenv(DefaultTokenEnv, "")
	t.Setenv("motherduck_token", "")

	var (
		openCalls atomic.Int32
		failMu    sync.Mutex
		failures  []database.Failure
	)
	recordFailure := func(f database.Failure) {
		failMu.Lock()
		defer failMu.Unlock()
		failures = append(failures, f)
	}
	localOpener := func(ctx context.Context, cfg Config) (*duckdb.Pool, error) {
		resolved, err := resolve(cfg)
		if err != nil {
			reportFailure(cfg.ObserveFailure, "connect", err)
			return nil, err
		}
		openCalls.Add(1)
		pool, err := duckdb.OpenConfig(ctx, duckdb.Config{
			Path:           ":memory:",
			Threads:        1,
			MemoryLimit:    "128MB",
			AcquireTimeout: resolved.AcquireTimeout,
			ObserveFailure: failureObserver(resolved.ObserveFailure),
		})
		if errors.Is(err, duckdb.ErrUnavailable) {
			t.Skip("DuckDB requires supported CGO platform")
		}
		if err != nil {
			reportFailure(resolved.ObserveFailure, "connect", err)
			return nil, err
		}
		return pool, nil
	}

	// Closing an unused lazy pool must not open a connection and must reject later queries.
	unused := newWithOpener(Config{}, localOpener)
	if unused.Created() {
		t.Fatal("lazy pool should not be created before first use")
	}
	if err := unused.Close(); err != nil || unused.Close() != nil {
		t.Fatalf("closing unused lazy pool failed: %v", err)
	}
	if openCalls.Load() != 0 {
		t.Fatal("closing an unused lazy pool invoked the opener")
	}
	if _, err := unused.Query(ctx, "SELECT 1"); !errors.Is(err, duckdb.ErrClosed) {
		t.Fatalf("query on closed unused pool = %v, want ErrClosed", err)
	}

	// Missing token fails lazily on first use and retries once env is populated.
	pool := newWithOpener(Config{ObserveFailure: recordFailure}, localOpener)
	if pool.Created() {
		t.Fatal("pool reported Created before first use")
	}
	var missing *secrets.ConfigError
	if _, err := pool.Query(ctx, "SELECT 1"); !errors.As(err, &missing) || missing.StatusCode() != 503 || missing.ErrorKey() != "config.notConfigured" {
		t.Fatalf("missing token error = %v", err)
	}
	if pool.Created() || openCalls.Load() != 0 {
		t.Fatal("failed open marked pool as created")
	}

	t.Setenv(DefaultTokenEnv, "go-lazy-token")
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			rows, err := pool.Query(ctx, "SELECT $1::INT AS v", 42)
			if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != int32(42) {
				t.Errorf("concurrent lazy query failed: %+v %v", rows, err)
			}
		})
	}
	wg.Wait()
	if !pool.Created() || openCalls.Load() != 1 {
		t.Fatalf("lazy pool opened %d times (created=%t), want 1", openCalls.Load(), pool.Created())
	}

	// Migrations: jsonb + partial unique index translate; ON DELETE CASCADE is refused.
	migrations := fstest.MapFS{
		"schema/001_init.sql": {Data: []byte(`
			CREATE TABLE go_md_items (id VARCHAR PRIMARY KEY, payload JSONB, active BOOLEAN, code VARCHAR);
			CREATE UNIQUE INDEX go_md_active_code ON go_md_items (code) WHERE active IS TRUE;
		`)},
		"bad/001_cascade.sql": {Data: []byte(`
			CREATE TABLE go_md_child (id VARCHAR PRIMARY KEY, parent_id VARCHAR REFERENCES go_md_items(id) ON DELETE CASCADE);
		`)},
	}
	if err := pool.RunMigrations(ctx, migrations, "schema", database.MigrationOptions{Namespace: "md-ns"}); err != nil {
		t.Fatalf("RunMigrations failed: %v", err)
	}
	if err := pool.RunMigrations(ctx, migrations, "bad", database.MigrationOptions{Namespace: "md-bad"}); !errors.Is(err, duckdb.ErrUnsupported) {
		t.Fatalf("expected ErrUnsupported for ON DELETE CASCADE, got %v", err)
	}

	// DataStore JSON parsing + raw Query JSON text + core WithTransaction nested rollback.
	registry := new(bond.Registry)
	store := pool.DataStore()
	if err := database.SetPool(registry, pool); err != nil {
		t.Fatal(err)
	}
	if err := database.SetStore(registry, store); err != nil {
		t.Fatal(err)
	}
	created, err := store.Create(ctx, "go_md_items", database.Record{
		"id": "md-1", "payload": map[string]any{"k": "v"}, "active": true, "code": "A",
	})
	if err != nil || !reflect.DeepEqual(created.Data["payload"], map[string]any{"k": "v"}) {
		t.Fatalf("DataStore create failed: %+v %v", created, err)
	}
	rawRows, err := pool.Query(ctx, `SELECT payload FROM go_md_items WHERE id = $1`, "md-1")
	if err != nil || len(rawRows.Values) != 1 || rawRows.Values[0][0] != `{"k":"v"}` {
		t.Fatalf("raw query JSON text = %+v %v", rawRows, err)
	}
	// Partial unique index enforces uniqueness for active=true, allows duplicates for active=false.
	if _, err := store.Create(ctx, "go_md_items", database.Record{"id": "md-2", "payload": "{}", "active": false, "code": "A"}); err != nil {
		t.Fatalf("inactive duplicate rejected: %v", err)
	}
	if _, err := store.Create(ctx, "go_md_items", database.Record{"id": "md-3", "payload": "{}", "active": false, "code": "A"}); err != nil {
		t.Fatalf("second inactive duplicate rejected: %v", err)
	}
	if _, err := store.Create(ctx, "go_md_items", database.Record{"id": "md-dup", "payload": "{}", "active": true, "code": "A"}); err == nil {
		t.Fatal("active duplicate violated partial unique index")
	}

	abort := errors.New("go-md-abort")
	err = database.WithTransaction(ctx, registry, func(txCtx context.Context) error {
		if _, err := pool.Query(txCtx, "SELECT 1"); !errors.Is(err, database.ErrTransactionContext) {
			return fmt.Errorf("expected ErrTransactionContext on direct pool call, got %v", err)
		}
		if _, err := database.Exec(txCtx, registry, `INSERT INTO go_md_items (id, payload, active, code) VALUES ($1, $2, $3, $4)`, "md-tx", `{}`, false, "B"); err != nil {
			return err
		}
		return database.WithTransaction(txCtx, registry, func(innerCtx context.Context) error {
			if _, err := database.Query(innerCtx, registry, `SELECT id FROM go_md_items WHERE id = $1`, "md-tx"); err != nil {
				return err
			}
			return abort
		})
	})
	if !errors.Is(err, abort) {
		t.Fatalf("nested WithTransaction error = %v", err)
	}
	if rolled, err := store.FindByID(ctx, "go_md_items", "md-tx"); err != nil || rolled != nil {
		t.Fatalf("rolled-back row remained visible: %+v %v", rolled, err)
	}

	// Query failure reports sanitized Bond: "database-motherduck".
	if _, err := pool.Query(ctx, "SELECT * FROM go_no_such_motherduck_table"); err == nil {
		t.Fatal("expected query error on missing table")
	}
	failMu.Lock()
	var sawConnect, sawQuery bool
	for _, f := range failures {
		if f.Bond != "database-motherduck" {
			t.Errorf("unexpected bond in failure telemetry: %+v", f)
		}
		if f.Operation == "connect" && f.Code == "config.notConfigured" {
			sawConnect = true
		}
		if f.Operation == "query" {
			sawQuery = true
		}
	}
	failMu.Unlock()
	if !sawConnect || !sawQuery {
		t.Fatalf("missing expected failure telemetry: connect=%t query=%t", sawConnect, sawQuery)
	}

	// RunMigrationsOn rejects nil pool and works on a live *duckdb.Pool; NewMigrator closes after running.
	if err := RunMigrationsOn(ctx, nil, migrations, "schema", database.MigrationOptions{}); !errors.Is(err, duckdb.ErrClosed) {
		t.Fatalf("RunMigrationsOn(nil) = %v, want ErrClosed", err)
	}
	migrator := newMigratorWithOpener(Config{}, localOpener)
	if err := migrator(ctx, migrations, "schema", database.MigrationOptions{Namespace: "migrator-ns"}); err != nil {
		t.Fatalf("NewMigrator failed: %v", err)
	}

	// Process lifecycle readiness check & ordered shutdown hook.
	bindings := processlifecycle.NewBindings(nil)
	remove, err := pool.RegisterLifecycle(bindings)
	if err != nil {
		t.Fatal(err)
	}
	defer remove()
	lc, err := nethttp.New(nethttp.Config{ConsecutiveProbes: 1})
	if err != nil {
		t.Fatal(err)
	}
	if err := bindings.SetProvider(lc); err != nil {
		t.Fatal(err)
	}
	lc.MarkReady()
	if _, err := lc.RunWarmup(ctx); err != nil {
		t.Fatal(err)
	}
	handler := nethttp.Handler(lc, http.NotFoundHandler(), nethttp.HTTPOptions{})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/health/ready", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("readiness before shutdown = %d, want 200", rec.Code)
	}
	shutdown, err := lc.RunShutdownHooks(ctx, "test")
	if err != nil || len(shutdown.Hooks) != 1 || shutdown.Hooks[0].Name != "database-pool" || !shutdown.Hooks[0].OK {
		t.Fatalf("unexpected shutdown outcome: %+v %v", shutdown, err)
	}
	if err := pool.Ping(ctx); !errors.Is(err, duckdb.ErrClosed) {
		t.Fatalf("pool ping after shutdown = %v, want ErrClosed", err)
	}
}
