package pglite

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
)

func TestEmbeddedPGliteVectorSharesDatabaseWithPublishedProvider(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" {
		t.Skip("requires the pinned PGlite and pgvector packages")
	}
	data := filepath.Join(t.TempDir(), "go-pglite-vector")
	options := EmbeddedConfig{DataDir: data, ModulesDir: modules, Options: EngineOptions{Vector: true}}
	ctx := t.Context()
	pool, err := OpenEmbedded(ctx, options)
	if err != nil {
		t.Fatal("could not initialize the Go PGlite engine with pgvector")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if _, err := pool.Exec(ctx, `CREATE EXTENSION vector;
CREATE TABLE go_pglite_vector (id TEXT PRIMARY KEY, embedding VECTOR(3) NOT NULL);
INSERT INTO go_pglite_vector VALUES ('go-x', '[1,0,0]'), ('go-y', '[0,1,0]');
CREATE INDEX go_pglite_vector_cosine ON go_pglite_vector USING hnsw (embedding vector_cosine_ops);`); err != nil {
		t.Fatal("the Go engine could not write and index local vector fixtures")
	}
	if err := pool.Close(); err != nil {
		t.Fatal("the Go PGlite engine did not release the vector database")
	}
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedVectorFixture, data)
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	if err := command.Run(); err != nil {
		t.Fatal("the published TypeScript bond could not read and update the same vector database")
	}
	reopened, err := OpenEmbedded(ctx, options)
	if err != nil {
		t.Fatal("the Go PGlite engine could not reopen the updated vector database")
	}
	t.Cleanup(func() { _ = reopened.Close() })
	rows, err := reopened.Query(ctx, `SELECT id, embedding::text FROM go_pglite_vector ORDER BY embedding <=> $1::vector LIMIT 1`, "[0,0,1]")
	if err != nil || !reflect.DeepEqual(rows.Values, [][]any{{"go-ts-z", "[0,0,1]"}}) {
		t.Fatal("the native Go query could not find the vector written by the published TypeScript bond")
	}
}

const publishedVectorFixture = `
import assert from 'node:assert/strict';
import { vector } from '@electric-sql/pglite-pgvector';
import { createPool } from '@molecule/api-database-pglite';
const pool = createPool({dataDir: process.argv[1], pgliteOptions: {extensions: {vector}}});
try {
  const rank = await pool.query("SELECT id FROM go_pglite_vector ORDER BY embedding <=> '[1,0,0]'::vector LIMIT 1");
  assert.deepEqual(rank.rows, [{id: 'go-x'}]);
  await pool.query("INSERT INTO go_pglite_vector VALUES ('go-ts-z', '[0,0,1]')");
} finally {
  await pool.end();
}
`
