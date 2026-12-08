package motherduck

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	native "github.com/molecule-dev/molecule/go/bonds/database/duckdb"
	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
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
