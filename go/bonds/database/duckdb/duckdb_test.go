package duckdb

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
)

func TestDuckDBResourceCompatibilityPreflight(t *testing.T) {
	const typed = "CREATE TABLE go_example(payload jsonb, note VARCHAR DEFAULT 'jsonb'); -- jsonb should be literal\n"
	applied, err := TranslateMigration(typed)
	if err != nil || !strings.Contains(applied, "payload json,") || !strings.Contains(applied, "DEFAULT 'jsonb'") ||
		!strings.Contains(applied, "-- jsonb should be literal") {
		t.Fatalf("DuckDB migration translation modified literals or lost its alias: %v", err)
	}
	for _, text := range []string{
		"CREATE TABLE go_fk(id INT REFERENCES go_root(id) ON DELETE CASCADE)",
		"CREATE TABLE go_fk(id INT REFERENCES go_root(id) ON UPDATE SET NULL)",
		"CREATE UNIQUE INDEX go_unique ON go_root(id) INCLUDE(extra) WHERE enabled",
	} {
		if _, err := TranslateMigration(text); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("compatibility failed to reject a constraint it cannot preserve: %v", err)
		}
	}
	if _, err := TranslateMigration("BEGIN; SELECT 1; COMMIT; SELECT 2"); !errors.Is(err, database.ErrTransactionSQL) {
		t.Fatalf("migration accepted transaction commands inside its statements: %v", err)
	}
	if _, _, err := databaseConfig(Config{Path: "go-data?invalid"}); !errors.Is(err, ErrConfig) {
		t.Fatal("filesystem path was treated as connection settings")
	}
}

func TestLiveDuckDBPoolAndDataStore(t *testing.T) {
	ctx := t.Context()
	defaults := Config{Path: filepath.Join(t.TempDir(), "go-duckdb-fixture", "go-db.duckdb"), Threads: 1, MemoryLimit: "256MB"}
	pool, err := OpenConfig(ctx, defaults)
	if errors.Is(err, ErrUnavailable) {
		t.Skip("DuckDB requires supported CGO platform")
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	if _, err := os.Stat(defaults.Path); err != nil {
		t.Fatal("DuckDB did not provision its local file")
	}
	version, err := pool.Query(ctx, "SELECT version()")
	if err != nil || len(version.Values) != 1 || len(version.Values[0]) != 1 ||
		version.Values[0][0] != "v2.0.1" {
		t.Fatalf("native engine version does not match the pinned DuckDB release: %+v %v", version, err)
	}
	scripts := fstest.MapFS{"migrations/001_tables.sql": &fstest.MapFile{
		Data: []byte(`CREATE TABLE "go-items" (id VARCHAR PRIMARY KEY, title VARCHAR NOT NULL, payload jsonb);
CREATE TABLE "go-related" (id VARCHAR PRIMARY KEY, item VARCHAR REFERENCES "go-items"(id));`),
	}}
	if err := pool.Migrate(ctx, scripts, "migrations"); err != nil {
		t.Fatalf("native migration did not run all statements: %v", err)
	}
	if err := pool.Migrate(ctx, scripts, "migrations"); err != nil {
		t.Fatalf("native migration replay did not skip applied files: %v", err)
	}
	columns, err := pool.TableColumns(ctx, "go-items")
	if err != nil || !reflect.DeepEqual(columns, []string{"id", "title", "payload"}) {
		t.Fatalf("DuckDB columns: %+v %v", columns, err)
	}
	row, err := pool.DataStore().Create(ctx, "go-items", database.Record{
		"id": "go-item-1", "title": "go-initial", "payload": `{"source":"go-test"}`,
	})
	if err != nil || row.Data["title"] != "go-initial" {
		t.Fatalf("native DuckDB resource creation: %+v %v", row, err)
	}
	changed, err := pool.Exec(ctx, `UPDATE "go-items" SET title=$1 WHERE id=$2`, "go-updated", "go-item-1")
	if err != nil || changed != 1 {
		t.Fatalf("native affected rows: %d %v", changed, err)
	}
	rows, err := pool.Query(ctx, `SELECT $2 AS reversed, $1 AS original, 9007199254740999::BIGINT AS large, payload FROM "go-items"`, "go-first", "go-second")
	if err != nil || len(rows.Values) != 1 ||
		!reflect.DeepEqual(rows.Values[0], []any{"go-second", "go-first", "9007199254740999", `{"source":"go-test"}`}) {
		t.Fatalf("raw DuckDB order, precision and JSON: %+v %v", rows, err)
	}
	const partialWrite = `INSERT INTO "go-items" (id,title) VALUES ('go-unwanted','go-unwanted'); SELECT $1::INT`
	if _, err := pool.Exec(ctx, partialWrite, 1); !errors.Is(err, ErrBoundStatements) {
		t.Fatal("a multi-statement Exec with parameters reached the driver")
	}
	if _, err := pool.Query(ctx, partialWrite, 1); !errors.Is(err, ErrBoundStatements) {
		t.Fatal("a multi-statement Query with parameters reached the driver")
	}
	if item, err := pool.DataStore().FindByID(ctx, "go-items", "go-unwanted"); err != nil || item != nil {
		t.Fatal("rejecting a multi-statement bind still committed its first write")
	}
	if multi, err := pool.Query(ctx, `SELECT 1; SELECT 2`); err != nil || len(multi.Values) != 1 || multi.Values[0][0] != int32(2) {
		t.Fatalf("an unbound multi-statement query did not return its last result: %+v %v", multi, err)
	}
	forcedRollback := errors.New("go-artificial-abort")
	err = pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if _, err := pool.Query(ctx, "SELECT 1"); !errors.Is(err, database.ErrTransactionContext) {
			t.Fatalf("database pool did not refuse re-entry: %v", err)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO "go-items" VALUES ($1,$2,$3)`, "go-rollback", "go-hidden", `{}`); err != nil {
			return err
		}
		return forcedRollback
	})
	if !errors.Is(err, forcedRollback) {
		t.Fatalf("native transaction error: %v", err)
	}
	if row, err := pool.DataStore().FindByID(ctx, "go-items", "go-rollback"); row != nil || err != nil {
		t.Fatalf("native rollback retained an uncommitted row: %+v %v", row, err)
	}
	secondConfig := defaults
	secondConfig.AcquireTimeout = 30 * time.Millisecond
	second, err := OpenConfig(ctx, secondConfig)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	hold, err := pool.Connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := second.Query(ctx, "SELECT 1"); !errors.Is(err, ErrAcquire) {
		t.Fatalf("two file pools did not share the physical connection: %v", err)
	}
	if err := hold.Close(); err != nil {
		t.Fatal(err)
	}
	mismatch := defaults
	mismatch.Threads = 3
	if _, err := OpenConfig(ctx, mismatch); !errors.Is(err, ErrConflict) {
		t.Fatalf("conflicting configurations silently shared a file: %v", err)
	}
	if err := pool.Close(); err != nil {
		t.Fatal(err)
	}
	if row, err := second.DataStore().FindByID(ctx, "go-items", "go-item-1"); row["title"] != "go-updated" || err != nil {
		t.Fatalf("closing one pool closed a file still in use: %+v %v", row, err)
	}
	if err := second.Close(); err != nil {
		t.Fatal(err)
	}
	readOnly := defaults
	readOnly.ReadOnly = true
	reader, err := OpenConfig(ctx, readOnly)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	if item, err := reader.DataStore().FindByID(ctx, "go-items", "go-item-1"); err != nil || item["title"] != "go-updated" {
		t.Fatal("read-only DuckDB could not read the original row")
	}
	if _, err := reader.Exec(ctx, `DELETE FROM "go-items"`); err == nil {
		t.Fatal("a read-only DuckDB pool accepted a write")
	}
}
