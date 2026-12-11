package databaseremote

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	mysqlstore "github.com/molecule-dev/molecule/go/bonds/database/mysql"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

type fixtureResolver []netip.Addr

func (r fixtureResolver) LookupNetIP(context.Context, string, string) ([]netip.Addr, error) {
	return r, nil
}

func TestRemoteConnectionPolicy(t *testing.T) {
	resolver := fixtureResolver{netip.MustParseAddr("8.8.8.8"), netip.MustParseAddr("127.0.0.1")}
	input := Connection{URL: "postgres://go-user:go-mock-fixture@db.example.com/go-policy", Type: PostgreSQL}
	if _, err := resolveServer(t.Context(), input, Options{Resolver: resolver}); !errors.Is(err, &Error{RefusedTarget}) {
		t.Fatal("a mixed DNS answer did not fail closed")
	}
	target, err := resolveServer(t.Context(), input, Options{Resolver: resolver[:1]})
	if err != nil || target.address != "8.8.8.8" || target.host != "db.example.com" ||
		target.tlsSettings().ServerName != target.host || target.tlsSettings().InsecureSkipVerify {
		t.Fatal("the approved address was not pinned independently from certificate identity")
	}
	input.URL += "?application_name=go-foreign-option"
	if _, err := resolveServer(t.Context(), input, Options{Resolver: resolver[:1]}); !errors.Is(err, &Error{InvalidConfig}) {
		t.Fatal("an unrecognized client option was accepted")
	}
	if strings.Contains(fmt.Sprintf("%+v %#v", input, input), "go-mock-fixture") {
		t.Fatal("formatting a connection leaked its fixture password")
	}
	var serialized bytes.Buffer
	slog.New(slog.NewJSONHandler(&serialized, nil)).Info("go-remote fixture", "connection", input)
	if !strings.Contains(serialized.String(), `"type":"postgresql"`) ||
		strings.Contains(serialized.String(), "go-mock-fixture") || strings.Contains(serialized.String(), "db.example.com") {
		t.Fatal("structured connection logging did not preserve its type and redact the endpoint")
	}

	root, outside := t.TempDir(), t.TempDir()
	link := filepath.Join(root, "go-external")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal("failed to set up the path policy fixture")
	}
	for _, path := range []string{filepath.Join(outside, "go-test.db"), filepath.Join(link, "go-test.db")} {
		if _, err := Connect(t.Context(), Connection{URL: path, Type: SQLite}, Options{SQLiteRoots: []string{root}}); !errors.Is(err, &Error{InvalidConfig}) {
			t.Fatal("SQLite accepted a file outside its approved directory")
		}
	}
}

func TestRemoteSQLiteContract(t *testing.T) {
	root := t.TempDir()
	input := Connection{Type: SQLite, URL: filepath.Join(root, "go-remote.sqlite")}
	policy := Options{SQLiteRoots: []string{root}}
	checkRemoteDatabase(t, input, policy, "main", "?", "")
	db, err := Connect(t.Context(), input, policy)
	if err != nil {
		t.Fatal("could not reopen SQLite metadata fixture")
	}
	defer db.Disconnect()
	for _, statement := range []string{
		`CREATE TABLE go_legacy_keys (code TEXT PRIMARY KEY, description TEXT)`,
		`CREATE TEMP TABLE go_legacy_keys (code TEXT NOT NULL PRIMARY KEY, shadow TEXT)`,
	} {
		if _, err := db.RunQuery(t.Context(), statement, nil, QueryOptions{}); err != nil {
			t.Fatal("could not seed SQLite catalog fixture")
		}
	}
	tables, err := db.ListTables(t.Context(), "go-unused-schema")
	if err != nil || !slices.Contains(tables, TableInfo{"main", "go_legacy_keys", "table"}) {
		t.Fatal("SQLite browsing did not use its main schema")
	}
	description, err := db.DescribeTable(t.Context(), "go-unused-schema", "go_legacy_keys")
	if err != nil || description.Schema != "main" || len(description.Columns) != 2 ||
		!description.Columns[0].Nullable || !description.Columns[0].PrimaryKey || description.Columns[1].Name != "description" {
		t.Fatal("SQLite catalog lost a nullable legacy primary key or loaded a temporary shadow table")
	}
}

func TestRemotePostgreSQLLive(t *testing.T) {
	address, err := url.Parse(dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("invalid PostgreSQL test URL")
	}
	address.RawQuery = "sslmode=disable"
	input := Connection{Type: PostgreSQL, URL: address.String()}
	checkRemoteDatabase(t, input, Options{AllowPrivateNetworks: true}, "public", "$1", "SELECT pg_sleep(1)")
}

func TestRemoteMySQLLive(t *testing.T) {
	address, name := remoteMySQLFixture(t)
	checkRemoteDatabase(t, Connection{Type: MySQL, URL: address}, Options{AllowPrivateNetworks: true}, name, "?", "SELECT SLEEP(1)")
}

func remoteMySQLFixture(t *testing.T) (addressURL string, database string) {
	t.Helper()
	raw := os.Getenv("MOLECULE_TEST_MYSQL_URL")
	if raw == "" {
		t.Skip("set MOLECULE_TEST_MYSQL_URL for a live MySQL test")
	}
	address, err := url.Parse(raw)
	if err != nil {
		t.Fatal("invalid MySQL test URL")
	}
	address.Path, address.RawPath = "", ""
	admin, err := mysqlstore.Open(t.Context(), address.String())
	if err != nil {
		t.Fatal("could not reach the MySQL maintenance server")
	}
	t.Cleanup(func() { admin.Close() })
	name := "go-molecule-" + strings.ToLower(rand.Text())
	quoted := "`" + name + "`"
	if _, err := admin.Exec(t.Context(), "CREATE DATABASE "+quoted); err != nil {
		t.Fatal("could not create the isolated MySQL fixture database")
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := admin.Exec(ctx, "DROP DATABASE "+quoted); err != nil {
			t.Error("could not remove the isolated MySQL fixture database")
		}
	})
	address.Path = "/" + name
	address.RawQuery = "ssl=false"
	return address.String(), name
}

func checkRemoteDatabase(t *testing.T, input Connection, policy Options, schema, placeholder, longQuery string) {
	t.Helper()
	db, err := Connect(t.Context(), input, policy)
	if err != nil {
		t.Fatalf("could not open the fixture: %v", err)
	}
	t.Cleanup(func() { db.Disconnect() })
	if db.Type() != input.Type || db.ReadOnly() {
		t.Fatal("the handle lost its connection settings")
	}
	for _, query := range []string{
		`CREATE TABLE parent_rows (a INTEGER NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a,b))`,
		`CREATE TABLE child_rows (id INTEGER NOT NULL PRIMARY KEY, x INTEGER NOT NULL, y INTEGER NOT NULL,
			flag VARCHAR(25) DEFAULT 'go-default', CONSTRAINT test_pair FOREIGN KEY (x,y) REFERENCES parent_rows(a,b))`,
		`CREATE UNIQUE INDEX child_pair ON child_rows(x,y)`,
		`CREATE VIEW child_preview AS SELECT id FROM child_rows`,
		`INSERT INTO parent_rows(a,b) VALUES (1,1),(2,2)`,
		`INSERT INTO child_rows(id,x,y) VALUES (1,1,1),(2,2,2)`,
	} {
		result, err := db.RunQuery(t.Context(), query, nil, QueryOptions{})
		if err != nil || strings.HasPrefix(query, "INSERT") && result.RowCount != 2 {
			t.Fatalf("fixture %s failed: %v", firstWord(query), err)
		}
	}
	schemas, err := db.ListSchemas(t.Context())
	if err != nil || !slices.Contains(schemas, SchemaInfo{Name: schema}) {
		t.Fatalf("default schema missing: %v", err)
	}
	tables, err := db.ListTables(t.Context(), "")
	if err != nil || !slices.Contains(tables, TableInfo{schema, "child_preview", "view"}) ||
		!slices.Contains(tables, TableInfo{schema, "child_rows", "table"}) {
		t.Fatalf("table and view discovery failed: %v", err)
	}
	description, err := db.DescribeTable(t.Context(), schema, "child_rows")
	if err != nil || len(description.Columns) != 4 || !description.Columns[0].PrimaryKey || description.Columns[0].Nullable ||
		description.Columns[3].DefaultValue == nil || !strings.Contains(*description.Columns[3].DefaultValue, "go-default") {
		t.Fatalf("column description failed: %v", err)
	}
	if !slices.ContainsFunc(description.Indexes, func(index IndexSchema) bool {
		return index.Name == "child_pair" && index.Unique && slices.Equal(index.Columns, []string{"x", "y"})
	}) || len(description.ForeignKeys) != 1 || !slices.Equal(description.ForeignKeys[0].ReferencedColumns, []string{"a", "b"}) ||
		!slices.Equal(description.ForeignKeys[0].Columns, []string{"x", "y"}) {
		t.Fatal("composite index or ordered foreign key missing")
	}
	if _, err := db.DescribeTable(t.Context(), schema, "go-missing"); !errors.Is(err, &Error{TableNotFound}) {
		t.Fatalf("missing table produced %v", err)
	}
	fixture := "go-quoted data ' item"
	updated, err := db.RunQuery(t.Context(), "UPDATE child_rows SET flag = "+placeholder+" WHERE id = 1", []any{fixture}, QueryOptions{})
	if err != nil || updated.RowCount != 1 {
		t.Fatalf("a parameterized write failed: %v", err)
	}
	if input.Type == PostgreSQL || input.Type == SQLite {
		checkReturningWrites(t, db, input.Type)
	}
	if err := db.Disconnect(); err != nil {
		t.Fatalf("disconnect failed: %v", err)
	}
	if err := db.Disconnect(); err != nil {
		t.Fatalf("disconnect was not idempotent: %v", err)
	}
	if _, err := db.ListTables(t.Context(), schema); !errors.Is(err, &Error{NotConnected}) {
		t.Fatalf("closed handle produced %v", err)
	}
	input.ReadOnly = true
	reader, err := Connect(t.Context(), input, policy)
	if err != nil || !reader.ReadOnly() {
		t.Fatalf("could not reopen the fixture read-only: %v", err)
	}
	t.Cleanup(func() { reader.Disconnect() })
	result, err := reader.RunQuery(t.Context(), "SELECT id, flag FROM child_rows ORDER BY id", nil, QueryOptions{MaxRows: 1})
	wantCount := int64(1)
	if input.Type == PostgreSQL {
		wantCount = 2
	}
	if err != nil || len(result.Columns) != 2 || len(result.Rows) != 1 || !result.Truncated || result.RowCount != wantCount || result.Rows[0]["flag"] != fixture {
		t.Fatalf("row cap or persisted data was incorrect: %v", err)
	}
	if _, err := reader.DescribeTable(t.Context(), schema, "child_rows"); err != nil {
		t.Fatalf("read-only metadata inspection failed: %v", err)
	}
	if _, err := reader.RunQuery(t.Context(), "/* go-fixture */ DELETE FROM child_rows", nil, QueryOptions{}); !errors.Is(err, &Error{ReadOnly}) {
		t.Fatalf("read-only mutation returned %v", err)
	}
	if longQuery != "" {
		if _, err := reader.RunQuery(t.Context(), longQuery, nil, QueryOptions{Timeout: 40 * time.Millisecond}); !errors.Is(err, &Error{Timeout}) {
			t.Fatalf("a timed-out query returned %v", err)
		}
	}
	if _, err := reader.RunQuery(t.Context(), "SELECT id FROM child_rows", nil, QueryOptions{}); err != nil {
		t.Fatalf("reader could not recover after a canceled query: %v", err)
	}
}

func checkReturningWrites(t *testing.T, db DB, engine Engine) {
	t.Helper()
	ctx := t.Context()
	if _, err := db.RunQuery(ctx, `CREATE TABLE go_returned_rows (id INTEGER PRIMARY KEY, changes INTEGER NOT NULL DEFAULT 0)`, nil, QueryOptions{}); err != nil {
		t.Fatal("could not create the row-producing write fixture")
	}
	wantCount := int64(1)
	if engine == PostgreSQL {
		wantCount = 2
	}
	inserted, err := db.RunQuery(ctx, `INSERT INTO go_returned_rows (id) VALUES (3), (4) RETURNING id`, nil, QueryOptions{MaxRows: 1})
	if err != nil || inserted.RowCount != wantCount || len(inserted.Columns) != 1 || inserted.Columns[0].Name != "id" ||
		len(inserted.Rows) != 1 || !inserted.Truncated {
		t.Fatalf("RETURNING lost its column, row, truncation, or affected count: %v", err)
	}
	updated, err := db.RunQuery(ctx, `WITH adjustment(value) AS (SELECT 1)
		UPDATE go_returned_rows SET changes = changes + (SELECT value FROM adjustment)`, nil, QueryOptions{})
	if err != nil || updated.RowCount != 2 || len(updated.Rows) != 0 || len(updated.Columns) != 0 {
		t.Fatalf("CTE write did not return the mutation receipt: %v", err)
	}
	result, err := db.RunQuery(ctx, `SELECT SUM(changes) AS total FROM go_returned_rows`, nil, QueryOptions{})
	if err != nil || len(result.Rows) != 1 || result.Rows[0]["total"] != int64(2) {
		t.Fatalf("a statement was lost or executed more than once: %v", err)
	}
}
