package duckdb

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	native "github.com/molecule-dev/molecule/go/bonds/database/duckdb"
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

const publishedDuckDBArchive = `
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const [mode, source, workspace, index, entry] = process.argv.slice(1)
const { createDuckdbExternalStateProvider } = await import(pathToFileURL(entry))
const projectId = 'go-duckdb-reference'
const provider = createDuckdbExternalStateProvider({ databasePaths: async () => [source] })
if (mode === 'restore') {
  const files = JSON.parse(await readFile(index, 'utf8'))
  const records = files.map(({ record }) => record)
  await provider.restore({ projectId, records, partPath: (name) => {
    const match = files.find(({ record }) => record.part === name)
    if (!match) throw new Error('Unexpected DuckDB archive part')
    return match.file
  } })
} else if (mode === 'capture') {
  const { records, parts } = await provider.capture({ projectId, workDir: workspace })
  if (parts.length !== 2 || records.length !== 2) throw new Error('DuckDB WAL is missing')
  const files = []
  for (const [i, record] of records.entries()) {
    if (parts[i].path !== record.part || !parts[i].content.length) throw new Error('Invalid DuckDB part')
    const file = workspace + '/go-published-part-' + i
    await writeFile(file, parts[i].content, { mode: 0o600 })
    files.push({ record, file })
  }
  await writeFile(index, JSON.stringify(files), { mode: 0o600 })
} else {
  throw new Error('Unexpected DuckDB fixture mode')
}
`

func TestDuckDBSnapshotFixtureProcess(t *testing.T) {
	target := os.Getenv("MOLECULE_TEST_DUCKDB_WAL_FIXTURE")
	if target == "" {
		return
	}
	if filepath.Base(target) != "go-live.duckdb" || !filepath.IsAbs(target) {
		t.Fatal("the WAL fixture requires its isolated test path")
	}
	db, err := native.Open(t.Context(), target)
	if err != nil {
		t.Fatal(err)
	}
	for _, piece := range []string{
		"CREATE TABLE note (message VARCHAR)",
		"INSERT INTO note VALUES ('go-before')",
		"CHECKPOINT",
		"UPDATE note SET message='go-in-wal'",
	} {
		if _, err := db.Exec(t.Context(), piece); err != nil {
			t.Fatal("could not create the DuckDB WAL fixture")
		}
	}
	// Closing the database checkpoints the WAL. Exit this dedicated child
	// after the committed update so the next connection must replay it.
	os.Exit(0)
}

func TestDuckDBWalReplayLive(t *testing.T) {
	ctx := t.Context()
	probe, err := native.Open(ctx, ":memory:")
	if errors.Is(err, native.ErrUnavailable) {
		t.Skip("this platform has no native DuckDB driver")
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := probe.Close(); err != nil {
		t.Fatal(err)
	}
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	directory := t.TempDir()
	target := filepath.Join(directory, "go-live.duckdb")
	seed := func(t *testing.T) {
		t.Helper()
		command := dumptool.Invocation{Program: binary, Directory: directory, Args: []string{"-test.run=^TestDuckDBSnapshotFixtureProcess$"},
			Environment: []string{"MOLECULE_TEST_DUCKDB_WAL_FIXTURE=" + target}}
		if err := dumptool.Run(t.Context(), command); err != nil {
			t.Fatalf("the native DuckDB fixture could not seed a committed WAL: %v", err)
		}
	}
	verifyRow := func(t *testing.T) {
		t.Helper()
		db, err := native.Open(t.Context(), target)
		if err != nil {
			t.Fatal(err)
		}
		result, queryErr := db.Query(t.Context(), "SELECT message FROM note")
		if err := db.Close(); err != nil || queryErr != nil || len(result.Values) != 1 || result.Values[0][0] != "go-in-wal" {
			t.Fatal("the restored DuckDB did not replay its committed WAL")
		}
	}
	seed(t)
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
	verifyRow(t)
	if err := p.Restore(ctx, input); !errors.Is(err, projectarchive.ErrInput) {
		t.Fatal("existing DuckDB was overwritten")
	}
	t.Run("PublishedTypeScriptRoundTrip", func(t *testing.T) {
		entry := os.Getenv("MOLECULE_TEST_DUCKDB_ARCHIVE_TS_ENTRY")
		if entry == "" {
			t.Skip("requires the pinned published DuckDB archive bond")
		}
		type part struct {
			Record projectarchive.ExternalRecord `json:"record"`
			File   string                        `json:"file"`
		}
		var files []part
		for _, record := range snapshot.Records {
			files = append(files, part{record, extracted[record.Part]})
		}
		index := filepath.Join(scratch, "go-duckdb-archive-index.json")
		encoded, err := json.Marshal(files)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(index, encoded, 0600); err != nil {
			t.Fatal(err)
		}
		ref := func(mode string) {
			t.Helper()
			command := dumptool.Invocation{Program: "node", Directory: scratch,
				Args: []string{"--input-type=module", "-e", publishedDuckDBArchive, mode, target, scratch, index, entry}}
			if err := dumptool.Run(t.Context(), command); err != nil {
				t.Fatalf("published TypeScript DuckDB %s failed: %v", mode, err)
			}
		}
		if err := os.Rename(target, target+"-native-restore"); err != nil {
			t.Fatal(err)
		}
		ref("restore")
		verifyRow(t)
		if err := os.Rename(target, target+"-published-restore"); err != nil {
			t.Fatal(err)
		}
		seed(t)
		ref("capture")
		encoded, err = os.ReadFile(index)
		if err != nil || json.Unmarshal(encoded, &files) != nil || len(files) != 2 {
			t.Fatal("published DuckDB capture did not include the database and WAL")
		}
		input.Records = nil
		for _, file := range files {
			input.Records = append(input.Records, file.Record)
			extracted[file.Record.Part] = file.File
			if err := os.Rename(file.Record.ID, file.File+".original"); err != nil {
				t.Fatal(err)
			}
		}
		if err := p.Restore(t.Context(), input); err != nil {
			t.Fatalf("native restore of published TypeScript DuckDB failed: %v", err)
		}
		verifyRow(t)
	})
}
