//go:build !js

package mysql

import (
	"encoding/json"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
)

func TestMySQLSharedPublishedTypeScriptDatabase(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_MYSQL_NODE_DIR")
	if fixture == "" {
		t.Skip("set MOLECULE_TEST_MYSQL_NODE_DIR to the pinned npm fixture")
	}
	ctx, pool := openLiveTestDatabase(t, nil)
	rows, err := pool.Query(ctx, "SELECT DATABASE()")
	if err != nil || len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		t.Fatal("could not identify the isolated MySQL database")
	}
	name, ok := rows.Values[0][0].(string)
	address, err := url.Parse(os.Getenv("MOLECULE_TEST_MYSQL_URL"))
	if err != nil || !ok || !strings.HasPrefix(name, "go-") {
		t.Fatal("refusing to use a MySQL schema outside the Go fixture")
	}
	address.Path, address.RawPath = "/"+name, ""
	dir := t.TempDir()
	write := func(name, statement string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(statement), 0600); err != nil {
			t.Fatal("could not write the MySQL fixture migration")
		}
	}
	const (
		table     = "go_shared_mysql"
		namespace = "go-published-mysql"
	)
	write("0001_schema.sql", `CREATE TABLE "go_shared_mysql" (
		id VARCHAR(128) PRIMARY KEY, label VARCHAR(96) NOT NULL,
		payload JSON, happened_at DATETIME(3)
	);`)
	options := database.MigrationOptions{Namespace: namespace}
	if err := pool.RunMigrations(ctx, os.DirFS(dir), ".", options); err != nil {
		t.Fatal("Go could not create the migration ledger and shared schema")
	}
	store := pool.DataStore()
	when := time.Date(2026, 12, 9, 13, 14, 15, 123_000_000, time.UTC)
	if _, err := store.Create(ctx, table, database.Record{
		"id": "go-native-row", "label": "go-native", "payload": map[string]any{"text": "go–native"}, "happened_at": when,
	}); err != nil {
		t.Fatal("Go could not save its typed MySQL fixture")
	}
	write("0002_data.sql", `INSERT INTO "go_shared_mysql" (id,label) VALUES ('go-typescript-migration','go-ts-migration');`)
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedMySQLScript, dir, namespace)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "MYSQL_URL=" + address.String()}
	output, err := command.Output()
	if err != nil || !strings.HasSuffix(strings.TrimSpace(string(output)), "published MySQL fixture passed") {
		t.Fatal("the published MySQL pool, store, and migrator did not finish the isolated fixture")
	}
	if err := pool.RunMigrations(ctx, os.DirFS(dir), ".", options); err != nil {
		t.Fatal("Go replayed a migration already recorded by the published runtime")
	}
	for id, label := range map[string]string{
		"go-native-row": "go-updated-in-typescript", "go-typescript-migration": "go-ts-migration", "go-typescript-row": "go-ts-created",
	} {
		row, err := store.FindByID(ctx, table, id)
		if err != nil || row["label"] != label {
			t.Fatal("Go could not read a row exchanged with the published MySQL runtime")
		}
	}
	row, err := store.FindByID(ctx, table, "go-typescript-row")
	var payload map[string]string
	encoded, isJSON := row["payload"].(json.RawMessage)
	recorded, isTime := row["happened_at"].(time.Time)
	if err != nil || !isJSON || !isTime || !recorded.Equal(when) || json.Unmarshal(encoded, &payload) != nil || payload["text"] != "go–typescript" {
		t.Fatal("Go did not decode the TypeScript-written MySQL JSON and timestamp")
	}
	if rolled, err := store.FindByID(ctx, table, "go-rolled-back"); err != nil || rolled != nil {
		t.Fatal("the published transaction left a rolled-back record in MySQL")
	}
}

const publishedMySQLScript = `
import assert from 'node:assert/strict'
import { createMigrator, createPool, createStore } from '@molecule/api-database-mysql'
import { create, setPool, setStore, withTransaction } from '@molecule/api-database'
const [directory, namespace] = process.argv.slice(1)
const pool = createPool({ connectionString: process.env.MYSQL_URL })
const store = createStore(pool)
setPool(pool)
setStore(store)
const table = 'go_shared_mysql'
try {
  const selected = await pool.query('SELECT DATABASE() AS fixture')
  assert.match(selected.rows[0].fixture, /^go-/)
  await createMigrator(directory, { namespace })()
  await createMigrator(directory, { namespace })()
  const ledger = await pool.query('SELECT file FROM _molecule_migrations ORDER BY file')
  assert.deepEqual(ledger.rows.map((row) => row.file), [namespace + '/0001_schema.sql', namespace + '/0002_data.sql'])
  const row = await store.findById(table, 'go-native-row')
  assert.equal(row.label, 'go-native')
  assert.deepEqual(row.payload, { text: 'go–native' })
  assert.equal(new Date(row.happened_at).toISOString(), '2026-12-09T13:14:15.123Z')
  assert.equal((await pool.query("SELECT CAST($2 AS SIGNED) AS go_first, '$1' AS literal, CAST($1 AS SIGNED) AS go_second", [5, 6])).rows[0].go_first, 6)
  assert.equal((await pool.query('SELECT /*!40101 CAST($1 AS SIGNED) + */ 3 AS parsed', [5])).rows[0].parsed, 8)
  assert.equal((await store.updateById(table, row.id, { label: 'go-updated-in-typescript' })).affected, 1)
  const created = await store.create(table, { id: 'go-typescript-row', label: 'go-ts-created',
    payload: { text: 'go–typescript' }, happened_at: '2026-12-09T13:14:15.123Z' })
  assert.equal(created.affected, 1)
  await assert.rejects(withTransaction(async () => {
    await create(table, { id: 'go-rolled-back', label: 'go-rollback' })
    throw new Error('go-fixture-rollback')
  }), /go-fixture-rollback/)
  assert.equal(await store.findById(table, 'go-rolled-back'), null)
  await assert.rejects(store.create(table, { id: 'go-typescript-row', label: 'go-duplicate' }),
    (error) => error.code === 'ER_DUP_ENTRY' || error.cause?.code === 'ER_DUP_ENTRY')
  process.stdout.write('published MySQL fixture passed')
} finally {
  await pool.end()
}
`
