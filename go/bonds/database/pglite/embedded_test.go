package pglite

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/core/database"
)

func TestEmbeddedPGliteBoundsConnectionWait(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" || runtime.GOOS == "windows" {
		t.Skip("requires the pinned PGlite packages and a Unix socket")
	}
	ctx := t.Context()
	pool, err := OpenEmbedded(ctx, EmbeddedConfig{ModulesDir: modules, DataDir: MemoryDirectory, AcquireTimeout: 300 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	holder, err := pool.Connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = holder.Close() })
	if _, err := pool.Query(ctx, "SELECT 1"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("query waited for a borrowed engine without honoring the timeout: %v", err)
	}
	if _, err := pool.Exec(ctx, "SELECT 1"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("exec waited for a borrowed engine without honoring the timeout: %v", err)
	}
	if conn, err := pool.Connect(ctx); !errors.Is(err, context.DeadlineExceeded) {
		if conn != nil {
			_ = conn.Close()
		}
		t.Fatalf("connect did not honor the engine acquisition timeout: %v", err)
	}
	if tx, err := pool.Begin(ctx); !errors.Is(err, context.DeadlineExceeded) {
		if tx != nil {
			_ = tx.Close()
		}
		t.Fatalf("begin did not honor the engine acquisition timeout: %v", err)
	}
	if err := holder.Close(); err != nil {
		t.Fatal(err)
	}
	rows, err := pool.Query(ctx, "SELECT 7::int FROM pg_sleep(0.45)")
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != int32(7) {
		t.Fatalf("the acquisition timeout canceled a running statement: %v", err)
	}
}

func TestEmbeddedPGliteRollsBackCanceledTransaction(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" || runtime.GOOS == "windows" {
		t.Skip("requires the pinned PGlite packages and a Unix socket")
	}
	ctx := t.Context()
	pool, err := OpenEmbedded(ctx, EmbeddedConfig{ModulesDir: modules, DataDir: MemoryDirectory})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	holder, err := pool.Connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = holder.Close() })
	if _, err := holder.Exec(ctx, "BEGIN"); !errors.Is(err, database.ErrTransactionSQL) {
		t.Fatalf("the dedicated checkout accepted raw transaction control: %v", err)
	}
	if err := holder.Close(); err != nil {
		t.Fatal(err)
	}
	txContext, cancel := context.WithCancel(ctx)
	defer cancel()
	tx, err := pool.Begin(txContext)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tx.Close() })
	if _, err := tx.Exec(txContext, "CREATE TABLE go_pglite_abandoned(id INT)"); err != nil {
		t.Fatal(err)
	}
	cancel()
	rows, err := pool.Query(ctx, "SELECT to_regclass('go_pglite_abandoned') IS NULL")
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != true {
		t.Fatalf("a canceled transaction exposed uncommitted data to the next caller: %v", err)
	}
}

func TestEmbeddedPGliteOwnsPrivateDiskAndMemoryEngines(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" || runtime.GOOS == "windows" {
		t.Skip("requires the pinned PGlite packages and a Unix socket")
	}
	ctx := t.Context()
	const table = "go_pglite_embedded"
	t.Run("disk", func(t *testing.T) {
		directory := filepath.Join(t.TempDir(), "go-pglite-data")
		cfg := EmbeddedConfig{DataDir: directory, ModulesDir: modules, Options: EngineOptions{
			ContribExtensions: []string{"pg_trgm"}, RelaxedDurability: true,
		}}
		failed := EmbeddedConfig{DataDir: directory, ModulesDir: t.TempDir()}
		if unexpected, err := OpenEmbedded(ctx, failed); !errors.Is(err, ErrEngine) {
			if unexpected != nil {
				_ = unexpected.Close()
			}
			t.Fatal("the managed engine accepted a deployment without the PGlite modules")
		}
		startup, cancel := context.WithCancel(ctx)
		pool, err := OpenEmbedded(startup, cfg)
		cancel()
		if err != nil {
			t.Fatalf("could not start the private PGlite engine: %v", err)
		}
		t.Cleanup(func() { _ = pool.Close() })
		resolvedDirectory, err := filepath.EvalSymlinks(directory)
		if err != nil || pool.DataDirectory() != resolvedDirectory {
			t.Fatal("the pool did not report its resolved database directory")
		}
		alias := filepath.Join(t.TempDir(), "go-pglite-alias")
		if err := os.Symlink(directory, alias); err != nil {
			t.Fatal(err)
		}
		other, err := OpenEmbedded(ctx, EmbeddedConfig{
			DataDir: alias, ModulesDir: modules, AcquireTimeout: 200 * time.Millisecond,
			Int8AsString: true,
		})
		if err != nil {
			t.Fatalf("could not share the engine through its physical directory: %v", err)
		}
		t.Cleanup(func() { _ = other.Close() })
		if release, err := lockDirectory(resolvedDirectory); !errors.Is(err, ErrDirectoryInUse) {
			if release != nil {
				_ = release()
			}
			t.Fatal("the engine did not retain its exclusive filesystem lock")
		}
		conflicting := EmbeddedConfig{DataDir: alias, Options: EngineOptions{RelaxedDurability: true}}
		if conflictingPool, err := OpenEmbedded(ctx, conflicting); !errors.Is(err, ErrDirectoryInUse) {
			if conflictingPool != nil {
				_ = conflictingPool.Close()
			}
			t.Fatal("the second pool accepted conflicting settings for its shared engine")
		}
		if _, err := pool.Exec(ctx, "CREATE TABLE "+table+" (id TEXT PRIMARY KEY, label TEXT NOT NULL)"); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, "CREATE EXTENSION pg_trgm"); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.DataStore().Create(ctx, table, database.Record{"id": "go-embedded", "label": "go-persistent"}); err != nil {
			t.Fatal(err)
		}
		const wide = int64(9007199254740993)
		plain, err := pool.Query(ctx, "SELECT $1::bigint", wide)
		if err != nil || !reflect.DeepEqual(plain.Values, [][]any{{wide}}) {
			t.Fatal("the typed handle lost the exact bigint")
		}
		text, err := other.Query(ctx, "SELECT 9007199254740993::bigint, 3::int, NULL::bigint")
		if err != nil || !reflect.DeepEqual(text.Values, [][]any{{"9007199254740993", int32(3), nil}}) {
			t.Fatal("the text handle changed integer precision, type, or null semantics")
		}
		if count, err := other.DataStore().Count(ctx, table, nil); err != nil || count != 1 {
			t.Fatal("text bigint mode changed the typed datastore count")
		}
		if err := other.WithinTransaction(ctx, func(txContext context.Context, tx database.Transaction) error {
			rows, err := tx.Query(txContext, "SELECT $1::bigint", wide)
			if err != nil || !reflect.DeepEqual(rows.Values, [][]any{{"9007199254740993"}}) {
				t.Fatal("a parameterized transaction lost text bigint mode")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if err := pool.WithinTransaction(ctx, func(txContext context.Context, _ database.Transaction) error {
			if _, err := other.Query(txContext, "SELECT 1"); !errors.Is(err, database.ErrTransactionContext) {
				t.Fatal("another handle bypassed the shared transaction guard")
			}
			row, err := other.DataStore().FindByID(txContext, table, "go-embedded")
			if err != nil || row["label"] != "go-persistent" {
				t.Fatal("the shared datastore did not use the active transaction")
			}
			if _, err := other.Query(ctx, "SELECT 1"); !errors.Is(err, context.DeadlineExceeded) {
				t.Fatal("the other handle did not use its own timeout while acquiring the shared checkout")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if err := pool.Close(); err != nil || pool.Close() != nil {
			t.Fatalf("could not release the first managed engine handle: %v", err)
		}
		if _, err := pool.Query(ctx, "SELECT 1"); !errors.Is(err, postgresql.ErrPoolClosed) {
			t.Fatal("a closed pool continued to use its shared engine")
		}
		row, err := other.DataStore().FindByID(ctx, table, "go-embedded")
		if err != nil || row["label"] != "go-persistent" {
			t.Fatal("closing a pool disconnected another pool")
		}
		if err := other.Close(); err != nil {
			t.Fatalf("could not stop the managed engine after its last close: %v", err)
		}
		cfg.DataDir = alias
		reopened, err := OpenEmbedded(ctx, cfg)
		if err != nil {
			t.Fatalf("could not restart the engine after releasing its directory lease: %v", err)
		}
		defer reopened.Close()
		if reopened.DataDirectory() != resolvedDirectory {
			t.Fatal("the pool reported the symbolic link instead of the database directory")
		}
		row, err = reopened.DataStore().FindByID(ctx, table, "go-embedded")
		if err != nil || row["label"] != "go-persistent" {
			t.Fatal("restarting the managed engine lost the persisted record")
		}
		rows, err := reopened.Query(ctx, "SELECT similarity('go-codex', 'go-code') > 0.5")
		if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != true {
			t.Fatalf("restarting the managed engine lost its configured extension: %v", err)
		}
	})
	t.Run("memory", func(t *testing.T) {
		t.Setenv(DataDirectoryKey, MemoryDirectory)
		t.Setenv(ModulesDirectoryKey, modules)
		config := EmbeddedConfig{}
		first, err := OpenEmbedded(ctx, config)
		if err != nil {
			t.Fatalf("could not start the in-memory engine: %v", err)
		}
		defer first.Close()
		second, err := OpenEmbedded(ctx, config)
		if err != nil {
			t.Fatalf("could not start an independent in-memory engine: %v", err)
		}
		defer second.Close()
		if first.DataDirectory() != MemoryDirectory || second.DataDirectory() != MemoryDirectory {
			t.Fatal("the in-memory pools did not report the memory directory")
		}
		if _, err := first.Exec(ctx, "CREATE TABLE "+table+" (id TEXT PRIMARY KEY)"); err != nil {
			t.Fatal(err)
		}
		rows, err := second.Query(ctx, "SELECT to_regclass($1) IS NULL", table)
		if err != nil || len(rows.Values) != 1 || len(rows.Values[0]) != 1 || rows.Values[0][0] != true {
			t.Fatal("separate in-memory engines shared schema state")
		}
	})
}

func TestEmbeddedPGliteRejectsInvalidExtensionNames(t *testing.T) {
	for _, names := range [][]string{{"external/module"}, {"pg_trgm", "pg_trgm"}, {""}} {
		pool, err := OpenEmbedded(t.Context(), EmbeddedConfig{Options: EngineOptions{ContribExtensions: names}})
		if pool != nil {
			_ = pool.Close()
		}
		if !errors.Is(err, ErrConfig) {
			t.Fatalf("configuration did not reject invalid extension names: %v", err)
		}
	}
}

func TestEmbeddedPGliteStartsWithLongTempDirectory(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" || runtime.GOOS == "windows" {
		t.Skip("requires the pinned PGlite packages and a Unix socket")
	}
	temp := filepath.Join(t.TempDir(), strings.Repeat("go-long-path-", 12))
	if err := os.Mkdir(temp, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMPDIR", temp)
	pool, err := OpenEmbedded(t.Context(), EmbeddedConfig{DataDir: MemoryDirectory, ModulesDir: modules})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	if err := pool.Ping(t.Context()); err != nil {
		t.Fatal(err)
	}
	if remaining, err := os.ReadDir(temp); err != nil || len(remaining) != 0 {
		t.Fatal("PGlite left an unusable socket directory behind in TMPDIR")
	}
}

func TestEmbeddedPGliteReturnsLastSimpleQueryResult(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" || runtime.GOOS == "windows" {
		t.Skip("requires the pinned PGlite packages and a Unix socket")
	}
	ctx := t.Context()
	pool, err := OpenEmbedded(ctx, EmbeddedConfig{DataDir: MemoryDirectory, ModulesDir: modules})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	check := func(query database.Executor) {
		t.Helper()
		const sql = `SELECT 'go;first' AS ignored; SELECT 9007199254740993::bigint AS tally, true AS verified, NULL::text AS missing`
		result, err := query.Query(ctx, sql)
		if err != nil || len(result.Fields) != 3 || result.Fields[0].Name != "tally" || len(result.Values) != 1 ||
			result.Values[0][0] != int64(9007199254740993) || result.Values[0][1] != true || result.Values[0][2] != nil {
			t.Fatal("the final result lost its columns, types, or null value")
		}
	}
	check(pool)
	conn, err := pool.Connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	check(conn)
	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Close()
	check(tx)
	result, err := tx.Query(ctx, `SELECT 1; CREATE TABLE go_pglite_sequence (id int)`)
	if err != nil || len(result.Fields) != 0 || len(result.Values) != 0 {
		t.Fatal("the final non-row statement returned an earlier SELECT result")
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Query(ctx, `SELECT $1::int; SELECT $1::int`, 1); err == nil {
		t.Fatal("a parameterized query accepted several SQL commands")
	}
	if _, err := pool.Query(ctx, `SELECT 1; SELECT * FROM go_pglite_sequence`); err == nil {
		t.Fatal("the final SQL error was discarded or the rolled-back table persisted")
	}
	check(pool)
}

func TestPGliteEmbeddedConfigValidationAndConnectObserver(t *testing.T) {
	ctx := t.Context()
	for _, cfg := range []EmbeddedConfig{
		{StartupTimeout: -time.Second},
		{AcquireTimeout: -time.Second},
		{DataDir: "idb://browser-only"},
		{DataDir: "   "},
		{DataDir: "bad\x00dir"},
		{ColumnDecoders: map[uint32]database.ColumnDecoder{0: func(v any) (any, error) { return v, nil }}},
		{ColumnDecoders: map[uint32]database.ColumnDecoder{20: nil}},
		{Options: EngineOptions{Extensions: []Extension{ExtensionAGE, ExtensionHashIDs, ExtensionIVM, ExtensionTextSearch, ExtensionUUIDv7, ExtensionPgTAP, ExtensionAGE}}},
	} {
		pool, err := OpenEmbedded(ctx, cfg)
		if pool != nil {
			_ = pool.Close()
		}
		if !errors.Is(err, ErrConfig) {
			t.Fatalf("invalid embedded config %+v was accepted: %v", cfg, err)
		}
	}

	var failures []database.Failure
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := OpenEmbedded(canceled, EmbeddedConfig{
		DataDir:        MemoryDirectory,
		ModulesDir:     t.TempDir(),
		ObserveFailure: func(f database.Failure) { failures = append(failures, f) },
	}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled OpenEmbedded = %v, want context.Canceled", err)
	}
	if len(failures) != 1 || failures[0].Bond != "database-pglite" || failures[0].Operation != "connect" || failures[0].Code != "canceled" {
		t.Fatalf("unexpected connect failure telemetry: %+v", failures)
	}

	failures = nil
	if _, err := OpenEmbedded(ctx, EmbeddedConfig{
		DataDir:        MemoryDirectory,
		ModulesDir:     t.TempDir(),
		StartupTimeout: 5 * time.Second,
		ObserveFailure: func(f database.Failure) { failures = append(failures, f) },
	}); !errors.Is(err, ErrEngine) {
		t.Fatalf("missing node modules OpenEmbedded = %v, want ErrEngine", err)
	}
	if len(failures) != 1 || failures[0].Bond != "database-pglite" || failures[0].Operation != "connect" || failures[0].Code != "DatabaseError" {
		t.Fatalf("unexpected engine startup failure telemetry: %+v", failures)
	}
}
