package dumptool_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	sqlitedb "github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/bonds/projectarchive/sqlite"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

const sqliteArchiveNode = `
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [entry, action, target, workDir] = process.argv.slice(1);
const source = await import(pathToFileURL(entry));
const provider = source.createSqliteExternalStateProvider({ databasePaths: () => [target] });
if (action === 'capture') {
  const capture = await provider.capture({ projectId: 'go-archive', workDir });
  for (const part of capture.parts) part.content = Buffer.from(part.content).toString('base64');
  process.stdout.write(JSON.stringify(capture));
} else if (action === 'restore') {
  const { records, files } = JSON.parse(readFileSync(0, 'utf8'));
  await provider.restore({ projectId: 'go-archive', records, partPath: path => files[path] });
} else {
  process.exitCode = 2;
}
`

func TestSQLiteArchivePreflightsAllDeclaredFiles(t *testing.T) {
	ctx := t.Context()
	work := t.TempDir()
	first := filepath.Join(work, "go-first.sqlite")
	missing := filepath.Join(work, "go-missing.sqlite")
	if err := os.WriteFile(first, nil, 0600); err != nil {
		t.Fatal(err)
	}
	var paths []string
	var calls int
	provider, err := sqlite.New(sqlite.Config{
		DatabasePaths: func(context.Context, string) ([]string, error) { return paths, nil },
		Run:           func(context.Context, dumptool.Invocation) error { calls++; return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	input := projectarchive.ExternalCaptureInput{ProjectID: "go-archive", WorkDir: work}
	if _, err := provider.Capture(ctx, input); !errors.Is(err, projectarchive.ErrInput) || calls != 0 {
		t.Fatal("an unanswered resolver was treated as an empty project")
	}
	paths = []string{}
	if empty, err := provider.Capture(ctx, input); err != nil || empty.Parts == nil || empty.Records == nil ||
		len(empty.Parts) != 0 || len(empty.Records) != 0 || calls != 0 {
		t.Fatal("an explicitly empty project did not yield an empty archive")
	}
	paths = []string{first, missing}
	if _, err := provider.Capture(ctx, input); !errors.Is(err, dumptool.ErrData) || calls != 0 {
		t.Fatal("one absent configured database was discovered after starting a dump")
	}
	for _, record := range []projectarchive.ExternalRecord{
		{Kind: "sqlite", ID: filepath.Join(work, "go-undeclared.sqlite"), Part: "go-alien.sql"},
		{Kind: "sqlite", ID: missing, Part: "go-wrong-member.sql"},
	} {
		err := provider.Restore(ctx, projectarchive.ExternalRestoreInput{ProjectID: "go-archive",
			Records: []projectarchive.ExternalRecord{record}, PartPath: func(string) (string, error) { return "", nil }})
		if !errors.Is(err, projectarchive.ErrInput) || calls != 0 {
			t.Fatal("a mismatched SQLite archive record reached the restore tool")
		}
	}
}

func TestSQLiteTypeScriptArchiveInteroperabilityLive(t *testing.T) {
	source, tool := os.Getenv("MOLECULE_TEST_SQLITE_ARCHIVE_TS_ENTRY"), os.Getenv("MOLECULE_TEST_SQLITE_ARCHIVE_BIN")
	if source == "" || tool == "" {
		t.Skip("requires the compiled SQLite archive TypeScript entry point and the SQLite CLI")
	}
	if !filepath.IsAbs(source) || !filepath.IsAbs(tool) || filepath.Base(tool) != "sqlite3" {
		t.Fatal("use absolute paths to the TypeScript entry point and the SQLite CLI named sqlite3")
	}
	ctx := t.Context()
	work := t.TempDir()
	target := filepath.Join(work, "go-archive Café (two).sqlite")
	provider, err := sqlite.New(sqlite.Config{Tool: tool, DatabasePaths: func(context.Context, string) ([]string, error) { return []string{target}, nil }})
	if err != nil {
		t.Fatal(err)
	}
	db, err := sqlitedb.Open(ctx, target)
	if err != nil {
		t.Fatal("could not open the owned SQLite fixture")
	}
	t.Cleanup(func() { _ = db.Close() })
	for _, statement := range []string{
		`CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL, payload BLOB NOT NULL)`,
		`CREATE TABLE log (note TEXT NOT NULL)`,
		`CREATE TRIGGER add_note AFTER INSERT ON notes BEGIN INSERT INTO log VALUES (NEW.note); END`,
		`CREATE VIEW latest_note AS SELECT note, hex(payload) AS payload FROM notes ORDER BY id DESC LIMIT 1`,
		`INSERT INTO notes(note, payload) VALUES ('go-wal-before-capture', x'00AAFF')`,
	} {
		if _, err := db.Exec(ctx, statement); err != nil {
			t.Fatal("could not populate the SQLite archive fixture")
		}
	}
	moveDatabase := func(destination string) {
		t.Helper()
		for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
			err := os.Rename(target+suffix, filepath.Join(work, destination)+suffix)
			if err != nil && (suffix == "" || !errors.Is(err, os.ErrNotExist)) {
				t.Fatal("could not retire the previously restored disposable database")
			}
		}
	}
	runReference := func(action string, input []byte) []byte {
		t.Helper()
		command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", sqliteArchiveNode, source, action, target, work)
		command.Dir = work
		command.Env = []string{"PATH=" + filepath.Dir(tool) + string(os.PathListSeparator) + os.Getenv("PATH")}
		command.Stdin = bytes.NewReader(input)
		output, err := command.Output()
		if err != nil {
			t.Fatalf("the TypeScript SQLite archive %s did not succeed: %v", action, err)
		}
		return output
	}
	assertSnapshot := func(snapshot projectarchive.ExternalCapture) {
		t.Helper()
		part := "database/sqlite/" + dumptool.EncodeSegment(target) + ".sql"
		if len(snapshot.Records) != 1 || len(snapshot.Parts) != 1 || snapshot.Records[0].ID != target || snapshot.Records[0].Kind != "sqlite" ||
			snapshot.Records[0].Part != part || snapshot.Parts[0].Path != part || snapshot.Parts[0].Kind == nil || *snapshot.Parts[0].Kind != "database" ||
			snapshot.Parts[0].Meta["engine"] != "sqlite" || snapshot.Parts[0].Meta["source"] != target ||
			!bytes.Contains(snapshot.Parts[0].Content, []byte("go-wal-before-capture")) || !bytes.Contains(snapshot.Parts[0].Content, []byte("CREATE TRIGGER")) {
			t.Fatal("SQLite archive did not preserve the shared record, metadata, WAL row, and trigger")
		}
	}
	var fromNode projectarchive.ExternalCapture
	if err := json.Unmarshal(runReference("capture", nil), &fromNode); err != nil {
		t.Fatal("could not decode the TypeScript archive capture")
	}
	assertSnapshot(fromNode)
	if err := db.Close(); err != nil {
		t.Fatal("could not close the original SQLite fixture")
	}
	moveDatabase("go-original.sqlite")
	if err := provider.Restore(ctx, restoreInput(t, fromNode)); err != nil {
		t.Fatalf("Go did not restore the TypeScript SQLite artifact: %v", err)
	}
	restored, err := sqlitedb.Open(ctx, target)
	if err != nil {
		t.Fatal("could not open the TypeScript-written database restored by Go")
	}
	t.Cleanup(func() { _ = restored.Close() })
	if _, err := restored.Exec(ctx, `INSERT INTO notes(note,payload) VALUES ('go-second-wal-row', x'123456')`); err != nil {
		t.Fatal("Go restore lost the table, trigger, or auto-increment definition")
	}
	fromGo, err := provider.Capture(ctx, projectarchive.ExternalCaptureInput{ProjectID: "go-archive", WorkDir: work})
	if err != nil {
		t.Fatalf("Go did not snapshot the restored SQLite fixture: %v", err)
	}
	assertSnapshot(fromGo)
	if err := restored.Close(); err != nil {
		t.Fatal("could not close the Go-restored SQLite fixture")
	}
	moveDatabase("go-first-restore.sqlite")
	input := restoreInput(t, fromGo)
	part, err := input.PartPath(input.Records[0].Part)
	if err != nil {
		t.Fatal("could not prepare the Go archive for TypeScript restore")
	}
	wire, err := json.Marshal(map[string]any{"records": input.Records, "files": map[string]string{input.Records[0].Part: part}})
	if err != nil {
		t.Fatal(err)
	}
	runReference("restore", wire)
	final, err := sqlitedb.Open(ctx, target)
	if err != nil {
		t.Fatal("could not open the Go-written database restored by TypeScript")
	}
	t.Cleanup(func() { _ = final.Close() })
	result, err := final.Query(ctx, `SELECT note, payload, (SELECT count(*) FROM log) FROM latest_note`)
	if err != nil || len(result.Values) != 1 || result.Values[0][0] != "go-second-wal-row" || result.Values[0][1] != "123456" || result.Values[0][2] != int64(2) {
		t.Fatal("cross-runtime SQLite restore lost the second WAL commit, blob, view, or trigger results")
	}
}
