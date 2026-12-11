package pglite

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
)

func TestPGlitePublishedTypeScriptRoundTrip(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PGLITE_NODE_DIR")
	if modules == "" {
		t.Skip("requires the pinned published PGlite fixture modules")
	}
	folder := filepath.Join(t.TempDir(), "go-pglite-roundtrip")
	const table = "go_pglite_records"
	migrations := fstest.MapFS{
		"0001_create.sql": {Data: []byte(`CREATE TABLE go_pglite_records (
			id TEXT PRIMARY KEY, label TEXT NOT NULL, payload JSONB, happened_at TIMESTAMPTZ, tally BIGINT
		);`)},
	}
	ctx := t.Context()
	when := time.Date(2026, 12, 9, 13, 14, 15, 123_000_000, time.UTC)
	t.Run("GoWrites", func(t *testing.T) {
		pool, closePool := openFixture(t, modules, folder)
		defer closePool()
		if err := pool.RunMigrations(ctx, migrations, ".", database.MigrationOptions{}); err != nil {
			t.Fatalf("could not apply Go's PGlite migration: %v", err)
		}
		_, err := pool.DataStore().Create(ctx, table, database.Record{
			"id": "go-native", "label": "go-written", "payload": map[string]any{"text": "go-native"},
			"happened_at": when, "tally": int64(9007199254740993),
		})
		if err != nil {
			t.Fatalf("could not write Go's typed PGlite record: %v", err)
		}
	})
	if t.Failed() {
		return
	}
	t.Run("PublishedTypeScriptWrites", func(t *testing.T) {
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "-e", publishedPGliteFixture, folder)
		command.Dir = modules
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC"}
		output, err := command.CombinedOutput()
		if err != nil || !strings.HasSuffix(strings.TrimSpace(string(output)), "published PGlite fixture passed") {
			t.Fatalf("published PGlite contract did not finish: %v\n%s", err, output)
		}
	})
	if t.Failed() {
		return
	}
	t.Run("GoReadsAndMigrates", func(t *testing.T) {
		pool, closePool := openFixture(t, modules, folder)
		defer closePool()
		migrations["0002_seed.sql"] = &fstest.MapFile{Data: []byte(`INSERT INTO go_pglite_records (id, label) VALUES ('go-type-seed', 'go-typescript');`)}
		if err := pool.RunMigrations(ctx, migrations, ".", database.MigrationOptions{}); err != nil {
			t.Fatalf("Go replayed a migration recorded by published PGlite: %v", err)
		}
		store := pool.DataStore()
		row, err := store.FindByID(ctx, table, "go-ts")
		payload, _ := json.Marshal(row["payload"])
		recorded, isTime := row["happened_at"].(time.Time)
		if err != nil || row["label"] != "go-typescript" || !isTime || !recorded.Equal(when) ||
			string(payload) != `{"text":"go-typescript"}` || row["tally"] != int64(9007199254740993) {
			t.Fatalf("could not read typed data written by the published bond: %+v %v", row, err)
		}
		native, err := store.FindByID(ctx, table, "go-native")
		if err != nil || native["label"] != "go-updated" {
			t.Fatal("the published bond's mutation was not persisted")
		}
		if rolled, err := store.FindByID(ctx, table, "go-rolled-back"); err != nil || rolled != nil {
			t.Fatal("the published transaction left a rolled-back row in PGlite")
		}
	})
}

const publishedPGliteFixture = `
import assert from 'node:assert/strict'
import { realpath } from 'node:fs/promises'
import { applyMigrations, createPool, createStore, databasePgliteSecretDefinitions, sqlCapabilities } from '@molecule/api-database-pglite'
import { create, setPool, setStore, withTransaction } from '@molecule/api-database'

const table = 'go_pglite_records'
const pool = createPool({ dataDir: process.argv[1] })
const store = createStore(pool)
setPool(pool)
setStore(store)
const when = '2026-12-09T13:14:15.123Z'
try {
  const dataDir = databasePgliteSecretDefinitions.find(({ key }) => key === 'PGLITE_DATA_DIR')
  assert.equal(dataDir.required, false)
  assert.equal(dataDir.default, './data/pglite')
  for (const feature of ['fk-referential-action', 'partial-index', 'unique-partial-index']) {
    assert.equal(sqlCapabilities[feature].support, 'native')
  }
  const batch = await pool.query("SELECT 'go;first' AS ignored; SELECT 9007199254740993::bigint AS tally, true AS verified, NULL::text AS missing")
  assert.deepEqual(batch.rows, [{ tally: '9007199254740993', verified: true, missing: null }])
  assert.equal(await realpath(pool.dataDir), await realpath(process.argv[1]))
  await applyMigrations(pool, [
    { name: '0001_create.sql', sql: 'SELECT go_should_not_replay' },
    { name: '0002_seed.sql', sql: "INSERT INTO go_pglite_records (id, label) VALUES ('go-type-seed', 'go-typescript')" },
  ])
  const native = await store.findById(table, 'go-native')
  assert.equal(native.label, 'go-written')
  assert.deepEqual(native.payload, { text: 'go-native' })
  assert.equal(new Date(native.happened_at).toISOString(), when)
  assert.equal(native.tally, '9007199254740993')
  assert.equal((await store.updateById(table, native.id, { label: 'go-updated' })).affected, 1)
  assert.equal((await store.create(table, {
    id: 'go-ts', label: 'go-typescript', payload: { text: 'go-typescript' }, happened_at: when, tally: native.tally,
  })).affected, 1)
  await assert.rejects(withTransaction(async () => {
    await create(table, { id: 'go-rolled-back', label: 'go-rollback' })
    throw new Error('go-fixture-rollback')
  }), /go-fixture-rollback/)
  process.stdout.write('published PGlite fixture passed')
} finally {
  await pool.end()
}
`
