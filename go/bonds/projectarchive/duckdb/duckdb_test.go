package duckdb

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

func TestDuckDBRejectsMissingOrUnattachedFiles(t *testing.T) {
	target := filepath.Join(t.TempDir(), "go-duckdb")
	p, err := New(Config{DatabasePaths: func(context.Context, string) ([]string, error) { return []string{target}, nil }, MaxFileBytes: 10})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	input := projectarchive.ExternalCaptureInput{ProjectID: "go-external", WorkDir: t.TempDir()}
	if _, err := p.Capture(ctx, input); !errors.Is(err, dumptool.ErrData) {
		t.Fatal("missing declared DuckDB database was treated as absent")
	}
	if err := os.WriteFile(target, []byte("go-source"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, target+".wal"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Capture(ctx, input); !errors.Is(err, dumptool.ErrData) {
		t.Fatal("unreadable or unsafe WAL was treated as absent")
	}
	if err := os.Remove(target + ".wal"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target+".wal", []byte("go-wal"), 0600); err != nil {
		t.Fatal(err)
	}
	result, err := p.Capture(ctx, input)
	if err != nil || len(result.Records) != 2 || len(result.Parts) != 2 {
		t.Fatalf("known WAL did not travel with its database: %v", err)
	}
	path := filepath.Join(input.WorkDir, "go-wal")
	if err := os.WriteFile(path, result.Parts[1].Content, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(target + ".wal"); err != nil {
		t.Fatal(err)
	}
	if err := p.Restore(ctx, projectarchive.ExternalRestoreInput{ProjectID: input.ProjectID,
		Records: result.Records[1:], PartPath: func(string) (string, error) { return path, nil }}); !errors.Is(err, projectarchive.ErrInput) {
		t.Fatal("a WAL without its database was accepted")
	}
}

const seedDuckDB = `
import duckdb, os, sys
connection=duckdb.connect(sys.argv[1])
connection.execute("CREATE TABLE note (message VARCHAR)")
connection.execute("INSERT INTO note VALUES ('go-before')")
connection.execute("CHECKPOINT")
connection.execute("UPDATE note SET message='go-in-wal'")
os._exit(0)
`

const readDuckDB = `
import duckdb, sys
connection=duckdb.connect(sys.argv[1])
print(connection.execute("SELECT message FROM note").fetchone()[0])
connection.close()
`

func TestDuckDBWalReplayLive(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_DUCKDB_PYTHON_DIR")
	if fixture == "" {
		t.Skip("set MOLECULE_TEST_DUCKDB_PYTHON_DIR to the pinned DuckDB test installation")
	}
	ctx := t.Context()
	directory := t.TempDir()
	target := filepath.Join(directory, "go-live.duckdb")
	run := func(source string) string {
		t.Helper()
		command := exec.CommandContext(ctx, "python3", "-c", source, target)
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "PYTHONPATH=" + fixture, "PYTHONDONTWRITEBYTECODE=1"}
		out, err := command.Output()
		if err != nil {
			t.Fatalf("local DuckDB fixture failed: %v", err)
		}
		return strings.TrimSpace(string(out))
	}
	run(seedDuckDB)
	p, err := New(Config{DatabasePaths: func(context.Context, string) ([]string, error) { return []string{target}, nil }})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := p.Capture(ctx, projectarchive.ExternalCaptureInput{ProjectID: "go-external", WorkDir: directory})
	if err != nil || len(snapshot.Parts) != 2 || !strings.HasSuffix(snapshot.Records[1].ID, ".wal") || len(snapshot.Parts[1].Content) == 0 {
		t.Fatalf("live DuckDB WAL was absent from the archive: %v", err)
	}
	scratch := t.TempDir()
	extracted := map[string]string{}
	for i, record := range snapshot.Records {
		file := filepath.Join(scratch, filepath.Base(record.ID))
		if err := os.WriteFile(file, snapshot.Parts[i].Content, 0600); err != nil {
			t.Fatal(err)
		}
		extracted[record.Part] = file
		if err := os.Rename(record.ID, file+".original"); err != nil {
			t.Fatal(err)
		}
	}
	slices.Reverse(snapshot.Records)
	input := projectarchive.ExternalRestoreInput{ProjectID: "go-external", Records: snapshot.Records, PartPath: func(path string) (string, error) { return extracted[path], nil }}
	if err := p.Restore(ctx, input); err != nil {
		t.Fatal(err)
	}
	if value := run(readDuckDB); value != "go-in-wal" {
		t.Fatal("the restored DuckDB did not replay its committed WAL")
	}
	if err := p.Restore(ctx, input); !errors.Is(err, projectarchive.ErrInput) {
		t.Fatal("existing DuckDB was overwritten")
	}
}
