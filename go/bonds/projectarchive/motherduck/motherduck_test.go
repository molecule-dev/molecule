package motherduck

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	native "github.com/molecule-dev/molecule/go/bonds/database/duckdb"
	md "github.com/molecule-dev/molecule/go/bonds/database/motherduck"
	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

type fixtureEngine struct {
	source, target string
	imports        int
}

func (fixture *fixtureEngine) Export(ctx context.Context, database, directory string) error {
	if database != "go-archive" {
		return errors.New("fixture database not found")
	}
	pool, err := native.Open(ctx, fixture.source)
	if err != nil {
		return err
	}
	defer pool.Close()
	_, err = pool.Exec(ctx, "EXPORT DATABASE "+quotePath(directory)+" (FORMAT PARQUET)")
	return err
}

func (fixture *fixtureEngine) Import(ctx context.Context, database, directory string) error {
	fixture.imports++
	if database != "go-archive" {
		return errors.New("unexpected restore target")
	}
	pool, err := native.Open(ctx, fixture.target)
	if err != nil {
		return err
	}
	defer pool.Close()
	_, err = pool.Exec(ctx, "IMPORT DATABASE "+quotePath(directory))
	return err
}

func TestMotherDuckParquetArchiveRoundTripWithLocalDuckDB(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	engine := &fixtureEngine{source: filepath.Join(dir, "go-before.duckdb"), target: filepath.Join(dir, "go-after.duckdb")}
	pool, err := native.Open(ctx, engine.source)
	if err != nil {
		t.Fatal("could not open the local DuckDB fixture")
	}
	if _, err := pool.Exec(ctx, "CREATE TABLE go_fixture (id BIGINT PRIMARY KEY, note VARCHAR NOT NULL)"); err != nil {
		t.Fatal("could not create the source fixture")
	}
	if _, err := pool.Exec(ctx, "INSERT INTO go_fixture VALUES ($1, $2)", int64(12), "go-preserved"); err != nil {
		t.Fatal("could not seed the source fixture")
	}
	if err := pool.Close(); err != nil {
		t.Fatal("could not close the source fixture")
	}
	config := Config{Databases: func(context.Context, string) ([]string, error) { return []string{"mD:go-archive"}, nil }, Engine: engine,
		ApproveRestore: func(_ context.Context, input projectarchive.ExternalRestoreInput) error {
			if input.ProjectID != "go-project" {
				return ErrApproval
			}
			return nil
		}}
	provider, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	captured, err := provider.Capture(ctx, projectarchive.ExternalCaptureInput{ProjectID: "go-project", WorkDir: dir})
	if err != nil || len(captured.Parts) != 3 || len(captured.Records) != 3 {
		t.Fatalf("native parquet export did not produce all three parts: %v", err)
	}
	parts := make(map[string]string, len(captured.Parts))
	for _, part := range captured.Parts {
		if !strings.HasPrefix(part.Path, "database/motherduck/go-archive/") || part.Meta["engine"] != Kind || part.Meta["database"] != "go-archive" {
			t.Fatal("the exported artifact has incorrect routing metadata")
		}
		file := filepath.Join(dir, "go-part-"+filepath.Base(part.Path))
		if part.Meta["file"] == "schema.sql" || part.Meta["file"] == "load.sql" {
			file = filepath.Join(dir, filepath.Base(part.Path))
		}
		if err := os.WriteFile(file, part.Content, 0600); err != nil {
			t.Fatal("could not materialize the extracted fixture")
		}
		parts[part.Path] = file
	}
	input := projectarchive.ExternalRestoreInput{ProjectID: "go-project", Records: captured.Records, PartPath: func(key string) (string, error) {
		return parts[key], nil
	}}
	if err := provider.Restore(ctx, input); err != nil || engine.imports != 1 {
		t.Fatalf("native parquet import failed: %v", err)
	}
	restored, err := native.Open(ctx, engine.target)
	if err != nil {
		t.Fatal("could not open the restored local database")
	}
	defer restored.Close()
	rows, err := restored.Query(ctx, "SELECT id, note FROM go_fixture")
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != int64(12) || rows.Values[0][1] != "go-preserved" {
		t.Fatal("native restored state did not match the captured row")
	}
}

func TestMotherDuckArchiveRejectsUnapprovedAndIncompleteInputs(t *testing.T) {
	ctx := t.Context()
	engine := &fixtureEngine{}
	name := "go-archive"
	config := Config{Databases: func(context.Context, string) ([]string, error) { return []string{name}, nil }, Engine: engine}
	provider, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	record := projectarchive.ExternalRecord{Kind: Kind, ID: name + ":schema.sql", Part: artifact(name, "schema.sql"),
		Detail: map[string]projectarchive.DetailValue{"database": projectarchive.DetailString(name)}}
	part := filepath.Join(t.TempDir(), "schema.sql")
	if err := os.WriteFile(part, []byte("CREATE TABLE go_check (a INTEGER);\n"), 0600); err != nil {
		t.Fatal("could not write an isolated schema fixture")
	}
	input := projectarchive.ExternalRestoreInput{ProjectID: "go-project", Records: []projectarchive.ExternalRecord{record},
		PartPath: func(_ string) (string, error) { return part, nil }}
	if err := provider.Restore(ctx, input); !errors.Is(err, ErrApproval) || engine.imports != 0 {
		t.Fatal("unapproved archived SQL reached the engine")
	}
	config.ApproveRestore = func(context.Context, projectarchive.ExternalRestoreInput) error { return nil }
	provider, err = New(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := provider.Restore(ctx, input); !errors.Is(err, dumptool.ErrData) || engine.imports != 0 {
		t.Fatal("incomplete archive reached the engine")
	}
	input.Records[0].ID = name + ":../go-traversal.parquet"
	if err := provider.Restore(ctx, input); !errors.Is(err, projectarchive.ErrInput) || engine.imports != 0 {
		t.Fatal("an out-of-root archive path reached the engine")
	}
	private := rand.Text()
	config.Engine = failingEngine{message: private}
	provider, err = New(config)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Capture(ctx, projectarchive.ExternalCaptureInput{ProjectID: "go-project", WorkDir: t.TempDir()}); !errors.Is(err, dumptool.ErrDriver) || strings.Contains(err.Error(), private) {
		t.Fatal("upstream configuration appeared in archive errors")
	}
}

type failingEngine struct{ message string }

func (fixture failingEngine) Export(context.Context, string, string) error {
	return errors.New(fixture.message)
}
func (fixture failingEngine) Import(context.Context, string, string) error {
	return errors.New(fixture.message)
}

type catalogFixturePool struct {
	database.Pool
	checkout func(context.Context) (database.Connection, error)
}

func (p catalogFixturePool) Connect(ctx context.Context) (database.Connection, error) {
	return p.checkout(ctx)
}

type catalogFixtureConnection struct {
	database.Connection
	statements *[]string
}

func (c catalogFixtureConnection) Exec(ctx context.Context, sql string, args ...any) (int64, error) {
	switch sql {
	case `CREATE DATABASE IF NOT EXISTS "go-archive"`, `USE "go-archive"`:
		*c.statements = append(*c.statements, sql)
		return 0, nil
	}
	if !strings.HasPrefix(sql, "IMPORT DATABASE '") || !slices.Equal(*c.statements,
		[]string{`CREATE DATABASE IF NOT EXISTS "go-archive"`, `USE "go-archive"`}) {
		return 0, errors.New("the archive did not select the declared catalog on this connection")
	}
	*c.statements = append(*c.statements, "IMPORT DATABASE")
	return c.Connection.Exec(ctx, sql, args...)
}

func TestMotherDuckArchiveNativeCommandProtocol(t *testing.T) {
	const fixtureToken = "go-motherduck-catalog-fixture"
	source, target := filepath.Join(t.TempDir(), "go-source.duckdb"), filepath.Join(t.TempDir(), "go-target.duckdb")
	ctx := t.Context()
	seed, err := native.Open(ctx, source)
	if errors.Is(err, native.ErrUnavailable) {
		t.Skip("this platform has no native DuckDB driver")
	}
	if err != nil {
		t.Fatal(err)
	}
	if _, err := seed.Exec(ctx, "CREATE TABLE go_archive AS SELECT 42::BIGINT AS id, 'go-motherduck-restored' AS note"); err != nil {
		t.Fatal("could not seed the native archive fixture")
	}
	if err := seed.Close(); err != nil {
		t.Fatal(err)
	}
	provider, err := New(Config{Token: fixtureToken, TokenEnv: "GO_MOTHERDUCK_FIXTURE_TOKEN",
		Settings: map[string]string{"threads": "1"},
		Databases: func(_ context.Context, project string) ([]string, error) {
			if project != "go-motherduck-project" {
				return nil, projectarchive.ErrInput
			}
			return []string{"go-archive"}, nil
		},
		ApproveRestore: func(context.Context, projectarchive.ExternalRestoreInput) error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	engine := provider.config.Engine.(nativeEngine)
	var opened, statements []string
	checkouts := 0
	engine.open = func(ctx context.Context, config md.Config) (database.Pool, error) {
		if config.Token != fixtureToken || config.TokenEnv != "GO_MOTHERDUCK_FIXTURE_TOKEN" || config.Settings["threads"] != "1" {
			return nil, errors.New("incorrect archive connector configuration")
		}
		opened = append(opened, config.ConnectionString)
		switch config.ConnectionString {
		case "md:go-archive":
			return native.Open(ctx, source)
		case "md:":
			pool, err := native.Open(ctx, target)
			if err != nil {
				return nil, err
			}
			return catalogFixturePool{Pool: pool, checkout: func(ctx context.Context) (database.Connection, error) {
				checkouts++
				conn, err := pool.Connect(ctx)
				if err != nil {
					return nil, err
				}
				return catalogFixtureConnection{Connection: conn, statements: &statements}, nil
			}}, nil
		default:
			return nil, errors.New("unexpected archive catalog")
		}
	}
	provider.config.Engine = engine
	const project = "go-motherduck-project"
	work := t.TempDir()
	snapshot, err := provider.Capture(ctx, projectarchive.ExternalCaptureInput{ProjectID: project, WorkDir: work})
	if err != nil || len(snapshot.Parts) != 3 {
		t.Fatalf("native MotherDuck export did not produce a complete Parquet archive: %v", err)
	}
	paths := map[string]string{}
	for _, part := range snapshot.Parts {
		file := filepath.Join(work, filepath.Base(part.Path))
		if err := os.WriteFile(file, part.Content, 0600); err != nil {
			t.Fatal(err)
		}
		paths[part.Path] = file
	}
	if err := provider.Restore(ctx, projectarchive.ExternalRestoreInput{ProjectID: project, Records: snapshot.Records,
		PartPath: func(name string) (string, error) { return paths[name], nil }}); err != nil {
		t.Fatalf("native MotherDuck import did not complete: %v", err)
	}
	if !slices.Equal(opened, []string{"md:go-archive", "md:"}) || checkouts != 1 ||
		!slices.Equal(statements, []string{`CREATE DATABASE IF NOT EXISTS "go-archive"`, `USE "go-archive"`, "IMPORT DATABASE"}) {
		t.Fatal("archive commands did not remain scoped to the requested catalog and a single restore connection")
	}
	restored, err := native.Open(ctx, target)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = restored.Close() })
	rows, err := restored.Query(ctx, "SELECT id, note FROM go_archive")
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != int64(42) || rows.Values[0][1] != "go-motherduck-restored" {
		t.Fatal("the restored Parquet row did not match the source")
	}
}
