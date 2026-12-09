package d1

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ncruces/go-sqlite3"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
)

type sqliteBinding struct{ sqlite *sqlite.Pool }

func runSQL(ctx context.Context, sql database.Executor, stmt Statement) (Result, error) {
	upper := strings.ToUpper(strings.TrimSpace(stmt.SQL))
	if strings.HasPrefix(upper, "SELECT") || strings.Contains(upper, " RETURNING ") {
		rows, err := sql.Query(ctx, stmt.SQL, stmt.Params...)
		return Result{Rows: rows, Changes: int64(len(rows.Values))}, err
	}
	rows, err := sql.Exec(ctx, stmt.SQL, stmt.Params...)
	return Result{Changes: rows}, err
}

func (b sqliteBinding) Execute(ctx context.Context, stmt Statement) (Result, error) {
	return runSQL(ctx, b.sqlite, stmt)
}

func (b sqliteBinding) ExecuteBatch(ctx context.Context, statements []Statement) ([]Result, error) {
	results := make([]Result, 0, len(statements))
	err := b.sqlite.WithinTransaction(ctx, func(txContext context.Context, tx database.Transaction) error {
		for _, statement := range statements {
			result, err := runSQL(txContext, tx, statement)
			if err != nil {
				return err
			}
			results = append(results, result)
		}
		return nil
	})
	return results, err
}

func TestD1BindingAgainstNativeSQLite(t *testing.T) {
	ctx := t.Context()
	native, err := sqlite.OpenConfig(ctx, sqlite.Config{Path: filepath.Join(t.TempDir(), "go-d1-fixture.sqlite")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = native.Close() })
	var failure database.Failure
	p, err := New(Config{Binding: sqliteBinding{native}, ObserveFailure: func(item database.Failure) { failure = item }})
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Ping(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Exec(ctx, `CREATE TABLE "go-items" (id TEXT PRIMARY KEY, label TEXT NOT NULL, active INTEGER)`, "ignored-by-d1"); err != nil {
		t.Fatal(err)
	}
	store := p.DataStore()
	created, err := store.Create(ctx, "go-items", database.Record{"id": "go-one", "label": "go-label", "active": true})
	if err != nil || created.Data["label"] != "go-label" || created.Data["active"] != int64(1) {
		t.Fatalf("SQLite shared CRUD binding: %+v %v", created, err)
	}
	rows, err := p.Query(ctx, "SELECT $2 AS second, '$1' AS literal, $1 AS first, $2 AS repeated", "go-first", "go-second")
	if err != nil || len(rows.Values) != 1 || !reflect.DeepEqual(rows.Values[0], []any{"go-second", "$1", "go-first", "go-second"}) {
		t.Fatalf("out-of-order and repeated SQLite parameters: %+v %v", rows, err)
	}
	columns, err := p.TableColumns(ctx, "go-items")
	if err != nil || !reflect.DeepEqual(columns, []string{"id", "label", "active"}) {
		t.Fatalf("SQLite column discovery: %+v %v", columns, err)
	}
	if _, transactional := store.(database.TransactionalDataStore); transactional {
		t.Fatal("D1 store advertised interactive transactions")
	}
	if _, err := p.Begin(ctx); !errors.Is(err, ErrAtomic) {
		t.Fatalf("unsupported interactive transaction: %v", err)
	}
	if _, err := p.Exec(ctx, "BEGIN"); !errors.Is(err, database.ErrTransactionSQL) {
		t.Fatalf("raw transaction control accepted: %v", err)
	}
	connection, err := p.Connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := connection.Close(); err != nil {
		t.Fatal(err)
	}
	const insert = `INSERT INTO "go-items" (id, label, active) VALUES ($1,$2,$3)`
	if _, err := p.Batch(ctx, []Statement{
		{SQL: insert, Params: []any{"go-two", "go-batch", false}},
		{SQL: insert, Params: []any{"go-one", "go-conflict", false}},
	}); !errors.Is(err, ErrRemote) || !errors.Is(err, sqlite3.CONSTRAINT_PRIMARYKEY) ||
		failure != (database.Failure{Bond: "database-d1", Operation: "batch", Code: "1555"}) || strings.Contains(err.Error(), "go-items") {
		t.Fatalf("failed atomic batch reported success: %v", err)
	}
	if found, err := store.FindByID(ctx, "go-items", "go-two"); found != nil || err != nil {
		t.Fatalf("atomic batch left a partial mutation: %+v %v", found, err)
	}
}

func TestD1SchemaCapabilitiesOnNativeSQLite(t *testing.T) {
	ctx := t.Context()
	native, err := sqlite.OpenConfig(ctx, sqlite.Config{Path: filepath.Join(t.TempDir(), "go-d1-schema.sqlite")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = native.Close() })
	p, err := New(Config{Binding: sqliteBinding{native}})
	if err != nil {
		t.Fatal(err)
	}
	for feature, reference := range native.SQLCapabilities() {
		if actual := p.SQLCapabilities()[feature]; actual.Support != reference.Support || actual.Note == "" {
			t.Errorf("D1 capability %s does not match native SQLite support", feature)
		}
	}
	for _, statement := range []string{
		`CREATE TABLE go_parent (id TEXT PRIMARY KEY)`,
		`CREATE TABLE go_child (parent TEXT REFERENCES go_parent(id) ON DELETE CASCADE, label TEXT, active INTEGER NOT NULL)`,
		`CREATE INDEX go_child_inactive ON go_child (label) WHERE active = 0`,
		`CREATE UNIQUE INDEX go_child_active ON go_child (label) WHERE active = 1`,
		`INSERT INTO go_parent VALUES ('go-parent')`,
		`INSERT INTO go_child VALUES ('go-parent', 'go-label', 0), ('go-parent', 'go-label', 0), ('go-parent', 'go-label', 1)`,
	} {
		if _, err := p.Exec(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := p.Exec(ctx, `INSERT INTO go_child VALUES ('go-parent', 'go-label', 1)`); !errors.Is(err, ErrRemote) {
		t.Fatalf("D1 unique partial index failed to enforce matching rows: %v", err)
	}
	if _, err := p.Exec(ctx, `DELETE FROM go_parent WHERE id = $1`, "go-parent"); err != nil {
		t.Fatal(err)
	}
	if rows, err := p.Query(ctx, `SELECT label FROM go_child`); err != nil || len(rows.Values) != 0 {
		t.Fatalf("D1 binding did not cascade the parent deletion: %+v %v", rows, err)
	}
}

func TestD1CloudflareRESTProtocol(t *testing.T) {
	const account = "00001111222233330000111122223333"
	const db = "12345678-1234-1234-1234-123456789012"
	const authorizationFixture = "go-d1-fixture"
	var redirected atomic.Bool
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirected.Store(true)
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(other.Close)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/client/v4/accounts/"+account+"/d1/database/"+db+"/query" ||
			r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer "+authorizationFixture {
			t.Error("Cloudflare query used the wrong endpoint or scope")
		}
		var request Statement
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error("Cloudflare query was not JSON")
		}
		if request.SQL == "SELECT go_private" {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"success":false,"message":"go-sensitive-fixture"}`))
			return
		}
		if request.SQL == "SELECT go_redirect" {
			http.Redirect(w, r, other.URL, http.StatusTemporaryRedirect)
			return
		}
		if request.SQL != "SELECT ?, ?, ?" || len(request.Params) != 3 || request.Params[0] != float64(1) ||
			!reflect.DeepEqual(request.Params[1], []any{float64(1), float64(255)}) ||
			request.Params[2] != "2026-12-08T00:00:00Z" {
			t.Error("Cloudflare query did not preserve SQLite parameter types")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"success":true,"result":[{"success":true,"results":[{"z":3,"a":"go-row"},{"a":"go-row-2","z":4}],"meta":{"changes":2}}]}`))
	}))
	defer server.Close()
	t.Setenv("CLOUDFLARE_ACCOUNT_ID", account)
	t.Setenv("CLOUDFLARE_D1_DATABASE_ID", db)
	t.Setenv("CLOUDFLARE_API_TOKEN", authorizationFixture)
	if _, err := NewREST(RESTConfig{}); err != nil {
		t.Fatal("configured environment could not initialize the official endpoint")
	}
	if _, err := NewREST(RESTConfig{BaseURL: server.URL}); !errors.Is(err, ErrBinding) {
		t.Fatal("custom endpoint received ambient credentials")
	}
	binding, err := NewREST(RESTConfig{BaseURL: server.URL + "/client/v4", AccountID: account, DatabaseID: db, APIToken: authorizationFixture})
	if err != nil {
		t.Fatal(err)
	}
	var failure database.Failure
	pool, err := New(Config{Binding: binding, ObserveFailure: func(item database.Failure) { failure = item }})
	if err != nil {
		t.Fatal(err)
	}
	rows, err := pool.Query(t.Context(), "SELECT $1, $2, $3", true, []byte{1, 255}, time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC))
	if err != nil || !reflect.DeepEqual(rows.Fields, []database.Field{{Name: "z"}, {Name: "a"}}) ||
		!reflect.DeepEqual(rows.Values, [][]any{{int64(3), "go-row"}, {int64(4), "go-row-2"}}) {
		t.Fatalf("D1 response rows and ordering: %+v %v", rows, err)
	}
	var httpStatus cloudflareError
	if _, err := pool.Query(t.Context(), "SELECT go_private"); !errors.Is(err, ErrRemote) || strings.Contains(err.Error(), "go-sensitive-fixture") ||
		!errors.As(err, &httpStatus) || int(httpStatus) != http.StatusServiceUnavailable ||
		failure != (database.Failure{Bond: "database-d1", Operation: "query", Code: "D1Error"}) {
		t.Fatalf("D1 error leaked upstream data or lost telemetry: %+v %v", failure, err)
	}
	if _, err := pool.Batch(t.Context(), []Statement{{SQL: "SELECT 1"}}); !errors.Is(err, ErrAtomic) {
		t.Fatalf("REST binding advertised a batch it cannot guarantee: %v", err)
	}
	if _, err := pool.Query(t.Context(), "SELECT go_redirect"); !errors.Is(err, ErrRemote) || redirected.Load() {
		t.Fatal("Cloudflare client followed an unexpected redirect")
	}
}
