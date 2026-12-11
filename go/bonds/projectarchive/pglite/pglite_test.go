package pglite

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

type rejectingEngine struct{}

func (rejectingEngine) Dump(context.Context, string) (Dump, error) {
	return Dump{}, errors.New("unexpected engine dump")
}

func (rejectingEngine) Load(context.Context, string, []byte) (map[string]string, error) {
	return nil, errors.New("unexpected engine load")
}

func TestPGliteArchiveDeclarationAndTarPolicy(t *testing.T) {
	cfg := Config{Engine: rejectingEngine{}}
	ctx := t.Context()
	input := projectarchive.ExternalCaptureInput{ProjectID: "go-archive"}
	for _, directories := range [][]string{nil, {"idb://fixture"}, {MemoryDataDir, MemoryDataDir}} {
		cfg.DataDirs = func(context.Context, string) ([]string, error) { return directories, nil }
		p, err := New(cfg)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := p.Capture(ctx, input); !errors.Is(err, projectarchive.ErrInput) {
			t.Fatalf("unsafe data directory declaration did not fail closed: %v", err)
		}
	}
	cfg.DataDirs = func(context.Context, string) ([]string, error) { return []string{MemoryDataDir}, nil }
	cfg.MaxDataDirBytes = 4096
	p, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	memory, err := p.Capture(ctx, input)
	if err != nil || len(memory.Parts) != 0 || len(memory.Records) != 1 || memory.Records[0].Part != "" {
		t.Fatalf("memory-only archive record: %+v %v", memory, err)
	}
	if err := p.Restore(ctx, projectarchive.ExternalRestoreInput{ProjectID: input.ProjectID, Records: memory.Records}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"../outside", "/absolute", "base/../../outside", `base\outside`, "C:winpath", "PG_VERSION"} {
		var compressed bytes.Buffer
		z := gzip.NewWriter(&compressed)
		w := tar.NewWriter(z)
		for _, file := range []string{"PG_VERSION", name} {
			if err := w.WriteHeader(&tar.Header{Name: file, Mode: 0600, Size: 2}); err != nil {
				t.Fatal(err)
			}
			if _, err := w.Write([]byte("17")); err != nil {
				t.Fatal(err)
			}
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		if err := z.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err := p.inflate(compressed.Bytes()); !errors.Is(err, dumptool.ErrData) {
			t.Fatalf("invalid PGlite entry %q was accepted: %v", name, err)
		}
	}
}

const seedFixture = `
import { PGlite } from '@electric-sql/pglite'
const db = await PGlite.create(process.argv[1])
await db.exec('CREATE TABLE "go-record" (id serial, label text); INSERT INTO "go-record" (label) VALUES (\'go-preserved\');')
await db.close()
`

const readFixture = `
import { PGlite } from '@electric-sql/pglite'
const db = await PGlite.create(process.argv[1])
const { rows } = await db.query('SELECT label || \':\' || nextval(\'"go-record_id_seq"\') AS verified FROM "go-record"')
await db.close()
process.stdout.write(rows[0].verified)
`

const publishedArchiveFixture = `
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const [mode, source, workspace, recordsPath, archivePath, entry] = process.argv.slice(1)
const { createPgliteExternalStateProvider } = await import(pathToFileURL(entry))
const projectId = 'go-pglite-reference'
const provider = createPgliteExternalStateProvider({ dataDirs: async () => [source, 'memory://'] })
const verifyRecords = (records) => {
  const [database, memory] = records
  if (records.length !== 2 || database?.id !== source || database.kind !== 'pglite' || !database.part ||
      memory?.id !== 'memory://' || memory.detail?.durable !== false || memory.part) {
    throw new Error('Unexpected PGlite records')
  }
  return database.part
}
if (mode === 'restore') {
  const records = JSON.parse(await readFile(recordsPath, 'utf8'))
  const part = verifyRecords(records)
  await provider.restore({ projectId, records, partPath: (name) => {
    if (name !== part) throw new Error('Unexpected PGlite part')
    return archivePath
  } })
} else if (mode === 'capture') {
  const { records, parts } = await provider.capture({ projectId, workDir: workspace })
  if (parts.length !== 1 || parts[0].path !== verifyRecords(records)) throw new Error('Unexpected PGlite parts')
  await writeFile(archivePath, parts[0].content, { mode: 0o600 })
  await writeFile(recordsPath, JSON.stringify(records), { mode: 0o600 })
} else {
  throw new Error('Unexpected PGlite fixture mode')
}
`

func TestLivePGliteArchiveRestoresRowsAndSequence(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" {
		t.Skip("requires the pinned PGlite fixture modules")
	}
	ctx := t.Context()
	workspace := t.TempDir()
	source := filepath.Join(workspace, "go-pglite-archive")
	stored := filepath.Join(workspace, "go-pglite-snapshot.tar.gz")
	command := dumptool.Invocation{Program: "node", Directory: modules, Args: []string{"--input-type=module", "-e", seedFixture, source}}
	if err := dumptool.Run(ctx, command); err != nil {
		t.Fatalf("seed real PGlite: %v", err)
	}
	quiescence := 0
	engine, err := NewNodeEngine(NodeConfig{ModulesDir: modules, Quiesce: func(ctx context.Context, dir string, action func(context.Context) error) error {
		if dir != source {
			t.Fatal("capture requested quiescence for an unrelated database")
		}
		quiescence++
		return action(ctx)
	}})
	if err != nil {
		t.Fatal(err)
	}
	p, err := New(Config{DataDirs: func(context.Context, string) ([]string, error) {
		return []string{source, MemoryDataDir}, nil
	}, Engine: engine})
	if err != nil {
		t.Fatal(err)
	}
	capture, err := p.Capture(ctx, projectarchive.ExternalCaptureInput{ProjectID: "go-archive"})
	if err != nil || len(capture.Records) != 2 || len(capture.Parts) != 1 || quiescence != 1 {
		t.Fatalf("real PGlite archive: records=%d parts=%d quiescence=%d error=%v", len(capture.Records), len(capture.Parts), quiescence, err)
	}
	if err := os.WriteFile(stored, capture.Parts[0].Content, 0600); err != nil {
		t.Fatal(err)
	}
	input := projectarchive.ExternalRestoreInput{
		ProjectID: "go-archive", Records: capture.Records,
		PartPath: func(name string) (string, error) {
			if name != capture.Parts[0].Path {
				return "", projectarchive.ErrMissing
			}
			return stored, nil
		},
	}
	if err := p.Restore(ctx, input); !errors.Is(err, projectarchive.ErrInput) {
		t.Fatalf("restore overwrote occupied database: %v", err)
	}
	if err := os.Rename(source, source+"-old"); err != nil {
		t.Fatal(err)
	}
	tampered := bytes.Clone(capture.Parts[0].Content)
	tampered[0] ^= 0xff
	if err := os.WriteFile(stored, tampered, 0600); err != nil {
		t.Fatal(err)
	}
	if err := p.Restore(ctx, input); !errors.Is(err, projectarchive.ErrArtifact) {
		t.Fatalf("restore trusted a corrupt archive: %v", err)
	}
	if _, err := os.Lstat(source); !os.IsNotExist(err) {
		t.Fatalf("corrupt archive produced persistent state: %v", err)
	}
	if err := os.WriteFile(stored, capture.Parts[0].Content, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(source, 0700); err != nil {
		t.Fatal(err)
	}
	if err := p.Restore(ctx, input); err != nil {
		t.Fatalf("restore real PGlite archive: %v", err)
	}
	command.Args[2] = readFixture
	var output bytes.Buffer
	command.Stdout = &output
	if err := dumptool.Run(ctx, command); err != nil || output.String() != "go-preserved:2" {
		t.Fatalf("restored row or sequence differs: %q %v", output.String(), err)
	}

	t.Run("PublishedTypeScriptRoundTrip", func(t *testing.T) {
		entry := os.Getenv("MOLECULE_TEST_PGLITE_ARCHIVE_TS_ENTRY")
		if entry == "" {
			t.Skip("requires the pinned published PGlite archive bond")
		}
		scratch := t.TempDir()
		recordsPath := filepath.Join(scratch, "go-pglite-records.json")
		records, err := json.Marshal(capture.Records)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(recordsPath, records, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(source, source+"-native-restore"); err != nil {
			t.Fatal(err)
		}
		reference := func(mode string) {
			t.Helper()
			command := dumptool.Invocation{Program: "node", Directory: modules,
				Args: []string{"--input-type=module", "-e", publishedArchiveFixture, mode, source, scratch, recordsPath, stored, entry}}
			if err := dumptool.Run(t.Context(), command); err != nil {
				t.Fatalf("published PGlite archive %s failed: %v", mode, err)
			}
		}
		assertFixture := func(want string) {
			t.Helper()
			output.Reset()
			if err := dumptool.Run(t.Context(), command); err != nil || output.String() != want {
				t.Fatalf("cross-runtime PGlite archive did not restore the row and sequence: %q %v", output.String(), err)
			}
		}
		reference("restore")
		assertFixture("go-preserved:2")
		reference("capture")
		encoded, err := os.ReadFile(recordsPath)
		if err != nil || json.Unmarshal(encoded, &input.Records) != nil || len(input.Records) != 2 {
			t.Fatal("published PGlite capture did not describe the database and memory declaration")
		}
		if err := os.Rename(source, source+"-published-restore"); err != nil {
			t.Fatal(err)
		}
		if err := p.Restore(t.Context(), input); err != nil {
			t.Fatalf("native restore of the published PGlite snapshot failed: %v", err)
		}
		assertFixture("go-preserved:3")
	})
}
