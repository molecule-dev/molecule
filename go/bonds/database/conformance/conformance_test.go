package conformance_test

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	native "github.com/ncruces/go-sqlite3"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

type transactionalPool interface {
	database.Pool
	WithinTransaction(context.Context, func(context.Context, database.Transaction) error) error
}

func TestSQLiteConformance(t *testing.T) {
	var failures []database.Failure
	p, err := sqlite.OpenConfig(t.Context(), sqlite.Config{
		Path:           filepath.Join(t.TempDir(), "go-conformance.sqlite"),
		ObserveFailure: func(f database.Failure) { failures = append(failures, f) },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	for statement, value := range map[string]any{
		"PRAGMA foreign_keys": int64(1), "PRAGMA journal_mode": "wal", "PRAGMA busy_timeout": int64(5000),
	} {
		result, err := p.Query(t.Context(), statement)
		if err != nil || len(result.Values) != 1 || result.Values[0][0] != value {
			t.Fatalf("unexpected %s result: %v, %v", statement, result, err)
		}
	}
	rows, err := p.Query(t.Context(), `SELECT $2 AS "$9", '$8' /* $1 */ , $1, $2 -- $77`, 5, 6)
	if err != nil || len(rows.Values) != 1 || !reflect.DeepEqual(rows.Values[0], []any{int64(6), "$8", int64(5), int64(6)}) {
		t.Fatalf("bound result: %v %v", rows, err)
	}
	for _, statement := range []string{"SELECT $3", "SELECT $0", "SELECT $1, ?", "SELECT '$1'"} {
		if _, err := p.Query(t.Context(), statement, 42); !errors.Is(err, sqlite.ErrBind) {
			t.Fatalf("expected binding error for %s, got %v", statement, err)
		}
	}
	smokeTransactions(t, p)
	testRolledBackColumn(t, p, p.DataStore())
	if _, err := p.Exec(t.Context(), `INSERT INTO things (id, name) VALUES (6, $1), (6, $1)`, "private row"); !errors.Is(err, native.CONSTRAINT_PRIMARYKEY) {
		t.Fatalf("expected native unique error, got %v", err)
	}
	tx, err := p.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Close()
	if _, err = tx.Exec(t.Context(), `INSERT OR ROLLBACK INTO things (id, name) VALUES (5, 'duplicate')`); !errors.Is(err, native.CONSTRAINT_PRIMARYKEY) {
		t.Fatalf("expected auto-rollback, got %v", err)
	}
	if _, err = tx.Exec(t.Context(), `INSERT INTO things (id, name) VALUES (7, 'must not escape')`); !errors.Is(err, database.ErrTransactionFinished) {
		t.Fatalf("query escaped transaction: %v", err)
	}
	if err = tx.Close(); err != nil {
		t.Fatal(err)
	}
	deferredFailure(t, p, func(err error) bool { return errors.Is(err, native.CONSTRAINT_FOREIGNKEY) })
	if !hasFailure(failures, "commit", "787") {
		t.Fatalf("missing sanitized commit telemetry: %+v", failures)
	}
}

func TestPostgreSQLConformance(t *testing.T) {
	postgresConformance(t, "database-postgresql", func(observe database.Observer) (datastorePool, error) {
		return postgresql.OpenConfig(t.Context(), postgresql.Config{URL: dbtest.PostgreSQLURL(t), ObserveFailure: observe})
	})
}

func TestPGliteConformance(t *testing.T) {
	postgresConformance(t, "database-pglite", func(observe database.Observer) (datastorePool, error) {
		return dbtest.PGlite(t, observe)
	})
}

func postgresConformance(t *testing.T, bond string, open func(database.Observer) (datastorePool, error)) {
	t.Helper()
	var mu sync.Mutex
	var failures []database.Failure
	p, err := open(func(f database.Failure) {
		mu.Lock()
		defer mu.Unlock()
		failures = append(failures, f)
	})
	if err != nil {
		t.Fatal("could not open test pool")
	}
	defer p.Close()
	rows, err := p.Query(t.Context(), `SELECT $2::integer AS "$9", $tag$$8$tag$ AS value, $1::integer, $2::integer /* $7 */`, 5, 6)
	if err != nil || len(rows.Values) != 1 || !reflect.DeepEqual(rows.Values[0], []any{int32(6), "$8", int32(5), int32(6)}) ||
		rows.Fields[0].DataTypeID == 0 || rows.Fields[0].Name != "$9" {
		t.Fatalf("native bound result: %v %v", rows, err)
	}
	smokeTransactions(t, p)
	testRolledBackColumn(t, p, p.DataStore())
	tx, err := p.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Close()
	if _, err = tx.Exec(t.Context(), `INSERT INTO things (id, name) VALUES (5, $1)`, "private row"); !pgState(err, "23505") {
		t.Fatalf("expected native unique error type, got %T", err)
	}
	if err = tx.Commit(t.Context()); !errors.Is(err, pgx.ErrTxCommitRollback) {
		t.Fatalf("expected aborted transaction error, got %T", err)
	}
	deferredFailure(t, p, func(err error) bool { return pgState(err, "23503") })
	mu.Lock()
	defer mu.Unlock()
	if !hasFailure(failures, "exec", "23505") || !hasFailure(failures, "commit", "23503") {
		t.Fatalf("missing sanitized failure telemetry: %+v", failures)
	}
	for _, failure := range failures {
		if failure.Bond != bond {
			t.Fatalf("failure was attributed to %q, want %q", failure.Bond, bond)
		}
	}
}

func smokeTransactions(t *testing.T, pool transactionalPool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	if _, err := pool.Exec(ctx, `CREATE TABLE things (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	statement := `INSERT INTO things (id, name) VALUES ($1, $2) RETURNING name`
	rollback := errors.New("stop")
	if err := pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if _, err := tx.Query(ctx, statement, 4, "rolled back"); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Query(ctx, "SELECT 1"); !errors.Is(err, database.ErrTransactionContext) {
			t.Fatalf("pool escaped transaction: %v", err)
		}
		if _, err := pool.Begin(ctx); !errors.Is(err, database.ErrNestedTransaction) {
			t.Fatalf("nested transaction accepted: %v", err)
		}
		return rollback
	}); !errors.Is(err, rollback) {
		t.Fatalf("rollback callback error lost: %v", err)
	}
	if err := pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		rows, err := tx.Query(ctx, statement, 5, "retained")
		if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != "retained" {
			t.Fatalf("RETURNING insert: %v %v", rows, err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Query(ctx, statement, 8, "abandoned"); err != nil {
		t.Fatal(err)
	}
	if err = tx.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Query(ctx, "SELECT 1"); !errors.Is(err, database.ErrTransactionFinished) {
		t.Fatalf("released transaction use: %v", err)
	}
	conn, err := pool.Connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, "SELECT 1; BEGIN"); !errors.Is(err, database.ErrTransactionSQL) {
		t.Fatalf("unexpected raw transaction result: %v", err)
	}
	rows, err := conn.Query(ctx, `SELECT name FROM things ORDER BY id`)
	if err != nil || !reflect.DeepEqual(rows.Values, [][]any{{"retained"}}) {
		t.Fatalf("rollback leaked rows: %v %v", rows, err)
	}
	if err = conn.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Query(ctx, "SELECT 1"); err == nil {
		t.Fatal("released connection took a query")
	}
	for _, statement := range []string{
		`UPDATE things SET name = 'updated' WHERE id = $1 RETURNING name`,
		`DELETE FROM things WHERE id = $1 RETURNING name`,
	} {
		rows, err = pool.Query(ctx, statement, 5)
		if err != nil || !reflect.DeepEqual(rows.Values, [][]any{{"updated"}}) {
			t.Fatalf("RETURNING update/delete: %v %v", rows, err)
		}
	}
	if _, err = pool.Exec(ctx, `INSERT INTO things (id, name) VALUES (5, 'existing')`); err != nil {
		t.Fatal(err)
	}
}

func testRolledBackColumn(t *testing.T, pool transactionalPool, store database.DataStore) {
	t.Helper()
	ctx := t.Context()
	const table = "go_schema_change"
	if _, err := pool.Exec(ctx, `CREATE TABLE go_schema_change (label TEXT)`); err != nil {
		t.Fatal(err)
	}
	failure := errors.New("cancel schema change")
	if err := pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if _, err := tx.Exec(ctx, `ALTER TABLE go_schema_change ADD COLUMN id TEXT`); err != nil {
			return err
		}
		record := database.Record{"label": "temporary"}
		inserted, err := store.Create(ctx, table, record)
		id, _ := inserted.Data["id"].(string)
		if err != nil || uuid.Validate(id) != nil || len(record) != 1 {
			t.Errorf("transactional insert did not generate a UUID without altering the input: %v", err)
		}
		return failure
	}); !errors.Is(err, failure) {
		t.Fatalf("rollback lost the callback error: %v", err)
	}
	inserted, err := store.Create(ctx, table, database.Record{"label": "permanent"})
	if err != nil || !reflect.DeepEqual(inserted.Data, database.Record{"label": "permanent"}) {
		t.Fatalf("rolled-back schema affected the next insert: %v %v", inserted, err)
	}
	if _, err := pool.Exec(ctx, `CREATE TABLE go_database_default (id TEXT PRIMARY KEY DEFAULT 'database-id')`); err != nil {
		t.Fatal(err)
	}
	inserted, err = store.Create(ctx, "go_database_default", nil)
	if err != nil || inserted.Data["id"] != "database-id" {
		t.Fatalf("insert overrode a database default: %v %v", inserted, err)
	}
}

func deferredFailure(t *testing.T, pool database.Pool, check func(error) bool) {
	t.Helper()
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `CREATE TABLE child (parent INTEGER REFERENCES things(id) DEFERRABLE INITIALLY DEFERRED)`); err != nil {
		t.Fatal(err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Close()
	if _, err = tx.Exec(ctx, `INSERT INTO child VALUES (999)`); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(ctx); !check(err) {
		t.Fatalf("deferred foreign key error was lost: %T %v", err, err)
	}
	rows, err := pool.Query(ctx, "SELECT parent FROM child")
	if err != nil || len(rows.Values) != 0 {
		t.Fatalf("transaction survived failure: %v %v", rows, err)
	}
}

func pgState(err error, code string) bool {
	var native *pgconn.PgError
	return errors.As(err, &native) && native.Code == code
}

func hasFailure(failures []database.Failure, operation, code string) bool {
	for _, failure := range failures {
		if failure.Operation == operation && failure.Code == code {
			return true
		}
	}
	return false
}
