package pglite

import (
	"errors"
	"os"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/molecule-dev/molecule/go/core/database"
)

func TestPGliteCompatibleMigrations(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" || runtime.GOOS == "windows" {
		t.Skip("requires the pinned PGlite packages and a Unix socket")
	}
	newPool := func(t *testing.T) *EmbeddedPool {
		t.Helper()
		pool, err := OpenEmbedded(t.Context(), EmbeddedConfig{ModulesDir: modules, DataDir: MemoryDirectory})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = pool.Close() })
		return pool
	}
	checkRows := func(t *testing.T, pool *EmbeddedPool, query string, want [][]any) {
		t.Helper()
		rows, err := pool.Query(t.Context(), query)
		if err != nil || !reflect.DeepEqual(rows.Values, want) {
			t.Fatalf("wrong migration database state: %v, %v", rows.Values, err)
		}
	}
	const migration = `CREATE TABLE go_pglite_migration_items (id INT PRIMARY KEY)`
	t.Run("ordered-concurrent-and-repeatable", func(t *testing.T) {
		pool := newPool(t)
		ctx := t.Context()
		files := fstest.MapFS{
			"go-migrations/0002_seed.sql": {Data: []byte(`INSERT INTO go_pglite_migration_items VALUES (1)`)},
			"go-migrations/notes.txt":     {Data: []byte(`SELECT go_do_not_execute`)},
			"go-migrations/0001_init.sql": {Data: []byte("BEGIN; " + migration + "; COMMIT;")},
		}
		run := pool.CreateMigrator(files, "go-migrations")
		type outcome struct {
			results []MigrationResult
			err     error
		}
		completed := make(chan outcome, 2)
		for range 2 {
			go func() {
				results, err := run(ctx)
				completed <- outcome{results, err}
			}()
		}
		counts := make(map[MigrationStatus]int)
		for range 2 {
			result := <-completed
			if result.err != nil || len(result.results) != 2 || result.results[0].Name != "0001_init.sql" || result.results[1].Name != "0002_seed.sql" {
				t.Fatalf("unordered migration results: %v, %v", result.results, result.err)
			}
			for _, file := range result.results {
				counts[file.Status]++
			}
		}
		if counts[MigrationApplied] != 2 || counts[MigrationAlreadyApplied] != 2 {
			t.Fatalf("concurrent migrations did not apply exactly once: %v", counts)
		}
		if _, err := pool.CreateMigrator(files, "go-missing")(ctx); err != nil {
			t.Fatal("an absent migration directory must be a no-op")
		}
		checkRows(t, pool, `SELECT id FROM go_pglite_migration_items`, [][]any{{int32(1)}})
	})
	t.Run("legacy-and-unapplied-duplicate", func(t *testing.T) {
		pool := newPool(t)
		ctx := t.Context()
		if _, err := pool.Exec(ctx, migration); err != nil {
			t.Fatal(err)
		}
		legacy := Migration{"0001_legacy.sql", migration}
		results, err := pool.ApplyMigrations(ctx, []Migration{legacy})
		if err != nil || !reflect.DeepEqual(results, []MigrationResult{{legacy.Name, MigrationAdopted}}) {
			t.Fatalf("legacy migration was not adopted: %v, %v", results, err)
		}
		bad := Migration{"0002_duplicate.sql", `INSERT INTO go_pglite_migration_items VALUES (2); ` + migration}
		results, err = pool.ApplyMigrations(ctx, []Migration{bad})
		if err != nil || !reflect.DeepEqual(results, []MigrationResult{{bad.Name, MigrationRetryable}}) {
			t.Fatalf("new duplicate was not reported for retry: %v, %v", results, err)
		}
		checkRows(t, pool, `SELECT count(*)::int FROM go_pglite_migration_items`, [][]any{{int32(0)}})
		checkRows(t, pool, `SELECT "file" FROM "`+MigrationLedger+`"`, [][]any{{legacy.Name}})
		bad.SQL = `INSERT INTO go_pglite_migration_items VALUES (2)`
		if _, err := pool.ApplyMigrations(ctx, []Migration{bad}); err != nil {
			t.Fatal("corrected migration could not run")
		}
		checkRows(t, pool, `SELECT id FROM go_pglite_migration_items`, [][]any{{int32(2)}})
	})
	t.Run("collects-failures-without-exposing-sql", func(t *testing.T) {
		pool := newPool(t)
		results, err := pool.ApplyMigrations(t.Context(), []Migration{
			{"0004_seed.sql", `INSERT INTO go_pglite_migration_items VALUES (4)`},
			{"0003_missing.sql", `SELECT * FROM go_should_not_expose`},
			{"0002_invalid.sql", `INSERT INTO go_pglite_migration_items VALUES (2); CREATE TABLE go_broken (`},
			{"0001_init.sql", migration},
		})
		if !errors.Is(err, database.ErrMigration) || !strings.Contains(err.Error(), "0002_invalid.sql") ||
			!strings.Contains(err.Error(), "0003_missing.sql") || strings.Contains(err.Error(), "go_should_not_expose") {
			t.Fatalf("unsafe or incomplete migration diagnostics: %v", err)
		}
		want := []MigrationResult{{"0001_init.sql", MigrationApplied}, {"0004_seed.sql", MigrationApplied}}
		if !reflect.DeepEqual(results, want) {
			t.Fatalf("successful files were not committed: %v", results)
		}
		checkRows(t, pool, `SELECT id FROM go_pglite_migration_items`, [][]any{{int32(4)}})
	})
}

func TestPGliteMigrationIdempotencyErrors(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{&pgconn.PgError{Code: "42P07"}, true},
		{&pgconn.PgError{Code: "42P16", Message: "multiple primary keys for table go_table"}, true},
		{&pgconn.PgError{Code: "42P16", Message: "invalid partition key"}, false},
		{&pgconn.PgError{Code: "42703", Message: `column "already exists" does not exist`}, false},
		{errors.New(`relation "go_table" already exists`), true},
		{nil, false},
	} {
		if IsIdempotencyError(tc.err) != tc.want {
			t.Errorf("idempotency classification failed for %v", tc.err)
		}
	}
}

func TestPGliteMigrationValidationAndIdempotency(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{&pgconn.PgError{Code: "42P07"}, true},
		{&pgconn.PgError{Code: "42701"}, true},
		{&pgconn.PgError{Code: "42710"}, true},
		{&pgconn.PgError{Code: "42P06"}, true},
		{&pgconn.PgError{Code: "42P04"}, true},
		{&pgconn.PgError{Code: "42723"}, true},
		{&pgconn.PgError{Code: "42P16", Message: "MULTIPLE PRIMARY KEYS FOR TABLE foo"}, true},
		{&pgconn.PgError{Code: "42P16", Message: "cannot define primary key"}, false},
		{&pgconn.PgError{Code: "23505", Message: "duplicate key value violates unique constraint"}, false},
		{errors.New("duplicate column name: email"), true},
		{errors.New("duplicate key name: pk"), true},
		{errors.New("duplicate object name: idx"), true},
		{errors.New("multiple primary keys for table items are not allowed"), true},
		{errors.New("syntax error at or near SELECT"), false},
	} {
		if got := IsIdempotencyError(tc.err); got != tc.want {
			t.Errorf("IsIdempotencyError(%v) = %t, want %t", tc.err, got, tc.want)
		}
	}

	var emptyPool Pool
	if res, err := emptyPool.ApplyMigrations(t.Context(), nil); err != nil || res != nil {
		t.Fatalf("empty ApplyMigrations = %v, %v", res, err)
	}
	for _, invalid := range []Migration{
		{Name: "", SQL: "SELECT 1"},
		{Name: ".", SQL: "SELECT 1"},
		{Name: "sub/0001.sql", SQL: "SELECT 1"},
		{Name: "../escape.sql", SQL: "SELECT 1"},
		{Name: "0001_huge.sql", SQL: strings.Repeat("a", maxMigrationBytes+1)},
	} {
		if _, err := emptyPool.ApplyMigrations(t.Context(), []Migration{invalid}); !errors.Is(err, database.ErrMigration) {
			t.Fatalf("invalid migration %q was accepted: %v", invalid.Name, err)
		}
	}

	if _, err := emptyPool.CreateMigrator(nil, ".")(t.Context()); !errors.Is(err, database.ErrMigration) {
		t.Fatalf("nil FS CreateMigrator = %v, want ErrMigration", err)
	}
	if _, err := emptyPool.CreateMigrator(fstest.MapFS{}, "../bad")(t.Context()); !errors.Is(err, database.ErrMigration) {
		t.Fatalf("invalid dir CreateMigrator = %v, want ErrMigration", err)
	}
	if res, err := emptyPool.CreateMigrator(fstest.MapFS{}, "missing")(t.Context()); err != nil || res != nil {
		t.Fatalf("missing dir CreateMigrator = %v, %v", res, err)
	}
	if res, err := emptyPool.CreateMigrator(fstest.MapFS{"dir/readme.txt": {Data: []byte("noop")}}, "dir")(t.Context()); err != nil || res != nil {
		t.Fatalf("non-sql dir CreateMigrator = %v, %v", res, err)
	}
}
