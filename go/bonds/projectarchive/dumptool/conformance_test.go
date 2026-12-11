package dumptool_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	mysqldb "github.com/molecule-dev/molecule/go/bonds/database/mysql"
	sqlitedb "github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/bonds/projectarchive/mysql"
	"github.com/molecule-dev/molecule/go/bonds/projectarchive/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/projectarchive/sqlite"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestDeclaredDatabasePreflight(t *testing.T) {
	var invoked int
	command := func(_ context.Context, spec dumptool.Invocation) error {
		invoked++
		if strings.Contains(strings.Join(spec.Args, " "), "go-pw") ||
			!strings.Contains(strings.Join(spec.Environment, " "), "PGPASSWORD=go-pw") {
			t.Error("database tools did not separate credentials from argv")
		}
		_, err := spec.Stdout.Write([]byte("go-fixture"))
		return err
	}
	configured := []string{"postgres://go-user:go-pw@127.0.0.1/go-db?sslmode=disable", "postgres://go-user:go-pw@127.0.0.1/go-db"}
	provider, err := postgresql.New(postgresql.Config{Run: command, DatabaseURLs: func(context.Context, string) ([]string, error) { return configured, nil }})
	if err != nil {
		t.Fatal(err)
	}
	input := projectarchive.ExternalCaptureInput{ProjectID: "go-archive", WorkDir: t.TempDir()}
	if _, err := provider.Capture(t.Context(), input); !errors.Is(err, projectarchive.ErrInput) || invoked != 0 {
		t.Fatal("duplicate provisioned schemas did not fail preflight")
	}
	configured = configured[:1]
	result, err := provider.Capture(t.Context(), input)
	if err != nil || invoked != 1 || len(result.Records) != 1 || result.Records[0].Part != "database/postgresql/go-db.dump" {
		t.Fatalf("declared snapshot failed: %v", err)
	}
	configured = nil
	if _, err := provider.Capture(t.Context(), input); !errors.Is(err, projectarchive.ErrInput) {
		t.Fatal("missing resolver result was mistaken for declared absence")
	}
	configured = []string{}
	empty, err := provider.Capture(t.Context(), input)
	if err != nil || empty.Records == nil || len(empty.Records) != 0 {
		t.Fatal("explicit no-owned-databases result did not succeed")
	}
}

func TestSQLitePortableSnapshotLive(t *testing.T) {
	tool := os.Getenv("MOLECULE_TEST_SQLITE_ARCHIVE_BIN")
	if tool == "" {
		t.Skip("set MOLECULE_TEST_SQLITE_ARCHIVE_BIN to SQLite CLI")
	}
	ctx := t.Context()
	directory := t.TempDir()
	target := filepath.Join(directory, "go-archive.sqlite")
	db, err := sqlitedb.Open(ctx, target)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for i, statement := range []string{
		"CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL)",
		"CREATE TABLE audit (note TEXT NOT NULL)",
		"CREATE TRIGGER note_audit AFTER INSERT ON notes BEGIN INSERT INTO audit VALUES (NEW.text); END",
		"CREATE VIEW visible_notes AS SELECT text FROM notes",
		"INSERT INTO notes(text) VALUES ('go-sqlite-fixture')",
	} {
		command := exec.CommandContext(ctx, tool, "-batch", "-bail", "-safe", "--", target, statement)
		if err := command.Run(); err != nil {
			t.Fatalf("could not seed disposable SQLite archive fixture at statement %d", i+1)
		}
	}
	provider, err := sqlite.New(sqlite.Config{Tool: tool, DatabasePaths: func(context.Context, string) ([]string, error) { return []string{target}, nil }})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := provider.Capture(ctx, projectarchive.ExternalCaptureInput{ProjectID: "go-archive", WorkDir: directory})
	if err != nil || len(snapshot.Parts) != 1 || !bytes.Contains(snapshot.Parts[0].Content, []byte("CREATE TRIGGER")) {
		t.Fatalf("live SQLite dump omitted expected content: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	backup := filepath.Join(directory, "go-original.sqlite")
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		if err := os.Rename(target+suffix, backup+suffix); err != nil && (suffix == "" || !errors.Is(err, os.ErrNotExist)) {
			t.Fatal(err)
		}
	}
	input := restoreInput(t, snapshot)
	if err := provider.Restore(ctx, input); err != nil {
		t.Fatalf("SQLite dump failed to restore: %v", err)
	}
	restored, err := sqlitedb.Open(ctx, target)
	if err != nil {
		t.Fatal(err)
	}
	defer restored.Close()
	result, err := restored.Query(ctx, "SELECT text FROM visible_notes")
	if err != nil || len(result.Values) != 1 || result.Values[0][0] != "go-sqlite-fixture" {
		t.Fatal("restored SQLite view lost its committed data")
	}
	if _, err := restored.Exec(ctx, "INSERT INTO notes(text) VALUES ('go-sqlite-trigger-fixture')"); err != nil {
		t.Fatal(err)
	}
	audit, err := restored.Query(ctx, "SELECT count(*) FROM audit")
	if err != nil || len(audit.Values) != 1 || audit.Values[0][0] != int64(2) {
		t.Fatal("restored SQLite trigger was not executed")
	}
	if err := provider.Restore(ctx, input); !errors.Is(err, projectarchive.ErrInput) {
		t.Fatal("restore did not protect an existing database")
	}
}

func TestPostgreSQLProjectDatabaseSnapshotLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_ARCHIVE_DOCKER") != "1" {
		t.Skip("requires local PostgreSQL Docker snapshot tools")
	}
	ctx := t.Context()
	address := dbtest.PostgreSQLURL(t)
	hostURL, err := url.Parse(address)
	if err != nil {
		t.Fatal("invalid isolated PostgreSQL URL")
	}
	hostURL.Host = net.JoinHostPort("127.0.0.1", "5432")
	container := archiveContainer(t, "MOLECULE_TEST_ARCHIVE_POSTGRES_CONTAINER", "codex-molecule-go-postgres-1")
	p, err := postgresql.New(postgresql.Config{Run: dockerTool(t, container),
		DatabaseURLs: func(context.Context, string) ([]string, error) { return []string{hostURL.String()}, nil }})
	if err != nil {
		t.Fatal(err)
	}
	db, err := pgx.Connect(ctx, address)
	if err != nil {
		t.Fatal("could not open isolated PostgreSQL database")
	}
	defer db.Close(ctx)
	for _, statement := range []string{
		"CREATE TABLE notes (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, text text NOT NULL)",
		"CREATE FUNCTION note_count() RETURNS bigint LANGUAGE SQL AS $$ SELECT count(*) FROM notes $$",
		"CREATE VIEW current_notes AS SELECT text FROM notes",
		"INSERT INTO notes(text) VALUES ('go-postgresql-fixture')",
	} {
		if _, err := db.Exec(ctx, statement); err != nil {
			t.Fatal("could not seed PostgreSQL fixture")
		}
	}
	snapshot, err := p.Capture(ctx, projectarchive.ExternalCaptureInput{ProjectID: "go-archive", WorkDir: t.TempDir()})
	if err != nil || len(snapshot.Parts) != 1 || !bytes.HasPrefix(snapshot.Parts[0].Content, []byte("PGDMP")) {
		t.Fatalf("expected a native PostgreSQL dump: %v", err)
	}
	change := func(t *testing.T) {
		t.Helper()
		if _, err := db.Exec(t.Context(), "UPDATE notes SET text='go-changed'"); err != nil {
			t.Fatal("could not update isolated PostgreSQL fixture")
		}
	}
	verify := func(t *testing.T) {
		t.Helper()
		var value string
		var count int64
		if err := db.QueryRow(t.Context(), "SELECT text, note_count() FROM current_notes").Scan(&value, &count); err != nil || value != "go-postgresql-fixture" || count != 1 {
			t.Fatal("restored PostgreSQL rows, view or routine did not match the snapshot")
		}
	}
	change(t)
	if err := p.Restore(ctx, restoreInput(t, snapshot)); err != nil {
		t.Fatalf("could not restore isolated PostgreSQL snapshot: %v", err)
	}
	verify(t)
	t.Run("PublishedTypeScriptRoundTrip", func(t *testing.T) {
		verifyRelationalReference(t, relationalReference{
			entry: "MOLECULE_TEST_ARCHIVE_POSTGRES_TS_ENTRY", factory: "createPostgresqlExternalStateProvider",
			container: container, uri: hostURL.String(), tools: []string{"pg_dump", "pg_restore"},
			bindings: []string{"PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGSSLMODE"},
		}, p, snapshot, change, verify)
	})
}

func TestMySQLProjectDatabaseSnapshotLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_ARCHIVE_DOCKER") != "1" {
		t.Skip("requires local MySQL Docker snapshot tools")
	}
	ctx := t.Context()
	address, err := url.Parse(os.Getenv("MOLECULE_TEST_MYSQL_URL"))
	if err != nil || address.Hostname() == "" {
		t.Fatal("configured MySQL test URL is unavailable")
	}
	address.Path, address.RawPath = "", ""
	admin, err := mysqldb.Open(ctx, address.String())
	if err != nil {
		t.Fatal("could not open MySQL test maintenance connection")
	}
	t.Cleanup(func() { _ = admin.Close() })
	name := "go-archive-" + strings.ToLower(rand.Text())
	quoted := string(rune(96)) + name + string(rune(96))
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+quoted); err != nil {
		t.Fatal("could not create isolated MySQL archive database")
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := admin.Exec(ctx, "DROP DATABASE "+quoted); err != nil {
			t.Error("could not remove isolated MySQL archive database")
		}
	})
	address.Path = "/" + name
	db, err := mysqldb.Open(ctx, address.String())
	if err != nil {
		t.Fatal("could not open isolated MySQL archive database")
	}
	defer db.Close()
	host := *address
	host.Host = net.JoinHostPort("127.0.0.1", "3306")
	container := archiveContainer(t, "MOLECULE_TEST_ARCHIVE_MYSQL_CONTAINER", "codex-molecule-go-mysql-1")
	p, err := mysql.New(mysql.Config{Run: dockerTool(t, container),
		DatabaseURLs: func(context.Context, string) ([]string, error) { return []string{host.String()}, nil }})
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		"CREATE TABLE notes (id BIGINT PRIMARY KEY AUTO_INCREMENT, text VARCHAR(128) NOT NULL)",
		"CREATE TRIGGER notes_before BEFORE INSERT ON notes FOR EACH ROW SET NEW.text=CONCAT('go-trigger:', NEW.text)",
		"CREATE PROCEDURE note_count() SELECT COUNT(*) FROM notes",
		"CREATE EVENT go_fixture_event ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 10 DAY DISABLE DO SELECT 1",
		"INSERT INTO notes(text) VALUES ('go-mysql-fixture')",
	} {
		if _, err := db.Exec(ctx, statement); err != nil {
			t.Fatal("could not seed isolated MySQL fixture")
		}
	}
	snapshot, err := p.Capture(ctx, projectarchive.ExternalCaptureInput{ProjectID: "go-archive", WorkDir: t.TempDir()})
	if err != nil || len(snapshot.Parts) != 1 {
		t.Fatalf("MySQL snapshot creation failed: %v", err)
	}
	data := snapshot.Parts[0].Content
	if !bytes.Contains(data, []byte("TRIGGER")) || !bytes.Contains(data, []byte("PROCEDURE")) || !bytes.Contains(data, []byte("EVENT")) {
		t.Fatal("native MySQL archive omitted procedural schema metadata")
	}
	change := func(t *testing.T) {
		t.Helper()
		if _, err := db.Exec(t.Context(), "UPDATE notes SET text='go-changed'"); err != nil {
			t.Fatal("could not update isolated MySQL fixture")
		}
	}
	verify := func(t *testing.T) {
		t.Helper()
		query, err := db.Query(t.Context(), "SELECT text FROM notes")
		if err != nil || len(query.Values) != 1 || textValue(query.Values[0][0]) != "go-trigger:go-mysql-fixture" {
			t.Fatal("restored MySQL row did not match snapshot")
		}
		procedures, err := db.Query(t.Context(), "SELECT count(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE() AND ROUTINE_NAME='note_count'")
		if err != nil || len(procedures.Values) != 1 || procedures.Values[0][0] != int64(1) {
			t.Fatal("MySQL routine was not restored")
		}
	}
	change(t)
	if err := p.Restore(ctx, restoreInput(t, snapshot)); err != nil {
		t.Fatalf("MySQL snapshot restore failed: %v", err)
	}
	verify(t)
	t.Run("PublishedTypeScriptRoundTrip", func(t *testing.T) {
		verifyRelationalReference(t, relationalReference{
			entry: "MOLECULE_TEST_ARCHIVE_MYSQL_TS_ENTRY", factory: "createMysqlExternalStateProvider",
			container: container, uri: host.String(), tools: []string{"mysqldump", "mysql"}, bindings: []string{"MYSQL_PWD"},
		}, p, snapshot, change, verify)
	})
}

func textValue(value any) string {
	switch value := value.(type) {
	case string:
		return value
	case []byte:
		return string(value)
	default:
		return ""
	}
}

func restoreInput(t *testing.T, snapshot projectarchive.ExternalCapture) projectarchive.ExternalRestoreInput {
	t.Helper()
	directory := t.TempDir()
	paths := map[string]string{}
	for _, part := range snapshot.Parts {
		path := filepath.Join(directory, filepath.Base(part.Path))
		if err := os.WriteFile(path, part.Content, 0600); err != nil {
			t.Fatal(err)
		}
		paths[part.Path] = path
	}
	return projectarchive.ExternalRestoreInput{ProjectID: "go-archive", Records: snapshot.Records,
		PartPath: func(name string) (string, error) { return paths[name], nil }}
}

func dockerTool(t *testing.T, container string) dumptool.Runner {
	t.Helper()
	return func(ctx context.Context, input dumptool.Invocation) error {
		args := []string{"exec", "-i"}
		for _, binding := range input.Environment {
			key, _, _ := strings.Cut(binding, "=")
			args = append(args, "--env", key)
		}
		args = append(args, container, input.Program)
		args = append(args, input.Args...)
		command := exec.CommandContext(ctx, "docker", args...)
		command.Env = append([]string{"PATH=" + os.Getenv("PATH"), "LANG=C", "LC_ALL=C"}, input.Environment...)
		command.Stdin, command.Stdout = input.Stdin, input.Stdout
		var diagnostic bytes.Buffer
		command.Stderr = &diagnostic
		err := command.Run()
		if err != nil {
			for _, sample := range []string{"unknown option", "connection refused", "Access denied", "SSL", "syntax error", "permission denied", "cannot read"} {
				if strings.Contains(diagnostic.String(), sample) {
					t.Logf("%s reported %s", input.Program, sample)
				}
			}
		}
		return err
	}
}
