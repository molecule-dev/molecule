package pglite

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
)

func TestPGliteRejectsUnknownOrDuplicatePackagedExtensions(t *testing.T) {
	for _, selection := range [][]Extension{{"go-unknown"}, {ExtensionAGE, ExtensionAGE}} {
		pool, err := OpenEmbedded(t.Context(), EmbeddedConfig{Options: EngineOptions{Extensions: selection}})
		if !errors.Is(err, ErrConfig) {
			if pool != nil {
				_ = pool.Close()
			}
			t.Fatal("PGlite accepted an unknown or repeated packaged extension")
		}
	}
}

func TestPGlitePackagedExtensionsShareDiskWithPublishedProvider(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" {
		t.Skip("requires the locked PGlite runtime and published TypeScript database provider")
	}
	data := filepath.Join(t.TempDir(), "go-pglite-packaged-extensions")
	config := EmbeddedConfig{DataDir: data, ModulesDir: modules, Options: EngineOptions{Extensions: []Extension{
		ExtensionAGE, ExtensionHashIDs, ExtensionIVM, ExtensionTextSearch, ExtensionUUIDv7, ExtensionPgTAP,
	}}}
	pool, err := OpenEmbedded(t.Context(), config)
	if err != nil {
		t.Fatal("could not start the Go engine with the packaged PGlite extensions")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if _, err := pool.Exec(t.Context(), `CREATE EXTENSION age;
CREATE EXTENSION pg_hashids;
CREATE EXTENSION pg_ivm;
CREATE EXTENSION pg_textsearch;
CREATE EXTENSION pg_uuidv7;
CREATE EXTENSION pgtap;
CREATE TABLE go_extension_receipts (id UUID DEFAULT uuid_generate_v7() PRIMARY KEY, label TEXT NOT NULL);
INSERT INTO go_extension_receipts (label) VALUES ('go-native');`); err != nil {
		t.Fatal("could not create the packaged extensions and generate a version seven UUID in Go")
	}
	if err := pool.Close(); err != nil {
		t.Fatal("could not release the shared extension fixture")
	}
	const interoperability = `
import assert from 'node:assert/strict';
import {createPool} from '@molecule/api-database-pglite';
const names = ['age','pg_hashids','pg_ivm','pg_textsearch','pg_uuidv7','pgtap'];
const extensions = {};
for (const name of names) extensions[name] = (await import('@electric-sql/pglite-'+name))[name];
const pool = createPool({dataDir:process.argv[1],pgliteOptions:{extensions}});
try {
  const loaded = await pool.query("SELECT extname::text AS name FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY extname");
  assert.deepEqual(loaded.rows.map(row=>row.name),names);
  const persisted = await pool.query("SELECT id::text, label FROM go_extension_receipts");
  assert.equal(persisted.rows[0].label,'go-native');
  assert.match(persisted.rows[0].id,/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  await pool.query("INSERT INTO go_extension_receipts (label) VALUES ('go-published')");
} finally {
  await pool.end();
}
`
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "-e", interoperability, data)
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	if err := command.Run(); err != nil {
		t.Fatal("the published TypeScript provider could not use the Go-created extensions on disk")
	}
	reopened, err := OpenEmbedded(t.Context(), config)
	if err != nil {
		t.Fatal("could not reopen the fixture with the same Go extension configuration")
	}
	t.Cleanup(func() { _ = reopened.Close() })
	rows, err := reopened.Query(t.Context(), `SELECT label, substring(id::text, 15, 1) FROM go_extension_receipts ORDER BY label`)
	if err != nil || !reflect.DeepEqual(rows.Values, [][]any{{"go-native", "7"}, {"go-published", "7"}}) {
		t.Fatal("Go could not read both providers' generated version seven UUIDs")
	}
}
