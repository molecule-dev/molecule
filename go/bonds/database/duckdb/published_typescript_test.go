package duckdb

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func TestPublishedDuckDBSharesFilesAndMigrationLedger(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_DUCKDB_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript DuckDB provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the TypeScript DuckDB fixture")
	}
	for _, origin := range []string{"go", "typescript", "legacy-go"} {
		t.Run(origin, func(t *testing.T) { verifySharedDatabase(t, reference, origin) })
	}
}

func verifySharedDatabase(t *testing.T, reference, origin string) {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, "go-migrations")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	config := Config{Path: filepath.Join(root, "go-shared.duckdb"), Threads: 1, MemoryLimit: "256MB"}
	namespace := "go-analytics"
	if origin == "legacy-go" {
		namespace = ""
	}
	const first = `CREATE TABLE go_shared(id VARCHAR PRIMARY KEY, payload JSONB);
INSERT INTO go_shared VALUES ('go-base', '{"source":"go-initial"}');
CREATE TABLE go_index_rows (id VARCHAR PRIMARY KEY, owner VARCHAR, scope VARCHAR, enabled BOOLEAN);
CREATE UNIQUE INDEX "go-partial-where" ON go_index_rows USING btree (owner, lower(scope))
  WHERE enabled IS TRUE AND scope NOT LIKE 'go-ignore,%';
CREATE INDEX "go-covering" ON go_index_rows USING btree (scope) WHERE enabled IS TRUE;
INSERT INTO go_index_rows VALUES ('go-off-a','go-owner','go-scope',false),
  ('go-off-b','go-owner','go-scope',false),('go-on','go-owner','go-scope',true);`
	const second = `INSERT INTO go_shared VALUES ('go-ts', '{"source":"go-typescript"}');`
	const third = `BEGIN WORK;
INSERT INTO go_shared VALUES ('go-native', '{"source":"go-native"}');
COMMIT WORK;`
	write := func(name, sql string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(sql), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("001_base.sql", first)
	const node = `
import assert from 'node:assert/strict';
import {applyMigrations,createPool,createStore} from '@molecule/api-database-duckdb';
const [path,dir,namespace,expectedCount] = process.argv.slice(1);
console.log = () => {};
const pool = createPool({path,threads:1,memoryLimit:'256MB'});
try {
  await applyMigrations(pool,dir,{namespace});
  const {rows} = await pool.query("SELECT id,json_extract_string(payload,'$.source') AS source FROM go_shared ORDER BY id");
  const {rows:ledger} = await pool.query('SELECT "file" FROM _molecule_migrations ORDER BY "file"');
  assert.equal(rows.length,Number(expectedCount));
  assert.equal(ledger.length,Number(expectedCount));
  for (const row of rows) assert.deepEqual((await createStore(pool).findById('go_shared',row.id)).payload,{source:row.source});
  const [precision] = (await pool.query('SELECT $2::VARCHAR AS later,$1::VARCHAR AS first,9007199254740999::BIGINT AS large',['go-a','go-b'])).rows;
  assert.deepEqual(precision,{later:'go-b',first:'go-a',large:'9007199254740999'});
  const [unconstrained] = (await pool.query('SELECT count(*) AS count FROM go_index_rows WHERE enabled IS FALSE')).rows;
  assert.equal(unconstrained.count,2);
  await assert.rejects(pool.query("INSERT INTO go_index_rows VALUES ('go-conflict','go-owner','GO-SCOPE',true)"), /duplicate key/i);
  process.stdout.write(JSON.stringify(rows.map(({id,source})=>[id,source])));
} finally { await pool.end(); }
`
	js := func(count int) [][]string {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", node, config.Path, dir, namespace, fmt.Sprint(count))
		cmd.Dir = reference
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC"}
		output, err := cmd.Output()
		var rows [][]string
		if err != nil || json.Unmarshal(output, &rows) != nil || len(rows) != count {
			t.Fatalf("published DuckDB could not reopen the fixture at row count %d", count)
		}
		return rows
	}
	goDB := func(task func(*Pool)) {
		t.Helper()
		pool, err := OpenConfig(t.Context(), config)
		if errors.Is(err, ErrUnavailable) {
			t.Skip("requires a supported CGO DuckDB platform")
		}
		if err != nil {
			t.Fatal("Go could not open the shared DuckDB file")
		}
		defer func() {
			if err := pool.Close(); err != nil {
				t.Error("Go could not release the shared DuckDB file")
			}
		}()
		task(pool)
	}
	apply := func(pool *Pool) {
		t.Helper()
		if err := pool.MigrateNamespace(t.Context(), os.DirFS(root), "go-migrations", namespace); err != nil {
			t.Fatalf("Go could not reconcile the shared migration ledger: %v", err)
		}
	}
	if origin == "typescript" {
		js(1)
	} else if origin == "legacy-go" {
		goDB(func(pool *Pool) {
			ctx := t.Context()
			translated, err := TranslateMigration(first)
			if err != nil {
				t.Fatal(err)
			}
			for _, script := range []string{translated, `CREATE TABLE _molecule_migrations (name VARCHAR PRIMARY KEY, signature VARCHAR NOT NULL)`} {
				if _, err := pool.Exec(ctx, script); err != nil {
					t.Fatalf("could not create the legacy Go ledger fixture: %v", err)
				}
			}
			if _, err := pool.Exec(ctx, `INSERT INTO _molecule_migrations VALUES ($1,$2)`, "001_base.sql", fmt.Sprintf("%x", sha256.Sum256([]byte(first)))); err != nil {
				t.Fatal("could not record the legacy checksum")
			}
		})
	}
	goDB(apply)
	write("002_ts.sql", second)
	js(2)
	write("003_go.sql", third)
	goDB(func(pool *Pool) {
		apply(pool)
		apply(pool)
		if _, err := pool.Exec(t.Context(), `INSERT INTO go_index_rows VALUES ('go-conflict','go-owner','GO-SCOPE',true)`); err == nil {
			t.Fatal("the migrated partial index did not protect the matching key")
		}
		var rows [][]string
		result, err := pool.Query(t.Context(), `SELECT id,json_extract_string(payload,'$.source') FROM go_shared ORDER BY id`)
		if err != nil {
			t.Fatal("could not read the shared data")
		}
		for _, values := range result.Values {
			id, idOK := values[0].(string)
			source, sourceOK := values[1].(string)
			if !idOK || !sourceOK {
				t.Fatal("unexpected shared DuckDB column types")
			}
			rows = append(rows, []string{id, source})
		}
		want := [][]string{{"go-base", "go-initial"}, {"go-native", "go-native"}, {"go-ts", "go-typescript"}}
		if !reflect.DeepEqual(rows, want) {
			t.Fatal("Go did not preserve the shared rows")
		}
		write("003_go.sql", third+" -- go-drift")
		if err := pool.MigrateNamespace(t.Context(), os.DirFS(root), "go-migrations", namespace); !errors.Is(err, ErrDrift) {
			t.Fatal("Go lost checksum validation for a written migration")
		}
		write("003_go.sql", third)
	})
	if rows := js(3); !reflect.DeepEqual(rows, [][]string{{"go-base", "go-initial"}, {"go-native", "go-native"}, {"go-ts", "go-typescript"}}) {
		t.Fatal("published DuckDB did not preserve the shared rows")
	}
}
