package databaseremote

import (
	"encoding/json"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestPublishedRemotePostgreSQLSharesQueryResults(t *testing.T) {
	fixture := publishedDatabaseFixture(t)
	address, err := url.Parse(dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("invalid isolated database fixture address")
	}
	address.RawQuery = "sslmode=disable"
	const read = `SELECT id, flag, active, amount, progress, payload, bytes, updated_at,
		ARRAY['go-one','go,two','NULL',NULL]::text[] AS tags,
		ARRAY[[1,NULL],[3,4]]::integer[] AS scores,
		ARRAY[9007199254740993,NULL]::bigint[] AS serials,
		ARRAY[true,false,NULL]::boolean[] AS switches,
		ARRAY['{"go-array":true}'::jsonb,NULL] AS payloads,
		ARRAY[1.25::numeric,'NaN'::numeric,NULL] AS decimals,
		ARRAY[decode('0080ff','hex'),NULL] AS blocks,
		ARRAY['2026-03-04T05:06:07.123456Z'::timestamptz,NULL] AS times,
		ARRAY[]::integer[] AS empty,
		POINT(1.25,-3.5) AS location,
		CIRCLE(POINT(1.25,-3.5),6.5) AS area,
		INTERVAL '1 year 3 months -2 days -01:02:03.004005' AS elapsed,
		ARRAY[POINT(1.25,-3.5),NULL] AS locations,
		ARRAY[INTERVAL '6 days 00:00:05.125',NULL] AS durations
		FROM go_remote_results WHERE id > $1 ORDER BY id`
	input := Connection{Type: PostgreSQL, URL: address.String()}
	db, err := Connect(t.Context(), input, Options{AllowPrivateNetworks: true})
	if err != nil {
		t.Fatal("could not open the isolated database from Go")
	}
	defer db.Disconnect()
	for _, statement := range []string{
		`CREATE TYPE go_remote_progress AS ENUM ('started','done')`,
		`CREATE TABLE go_remote_results (id BIGINT PRIMARY KEY, flag VARCHAR(60), active BOOLEAN, amount NUMERIC, progress go_remote_progress, payload JSONB, bytes BYTEA, updated_at TIMESTAMPTZ)`,
		`INSERT INTO go_remote_results VALUES (1, 'go-native', true, 12.34, 'done', '{"go-verified":true}', decode('0080ff','hex'), '2026-03-04T05:06:07.123456Z'), (2, NULL, false, 0, 'started', NULL, NULL, NULL)`,
	} {
		if _, err := db.RunQuery(t.Context(), statement, nil, QueryOptions{}); err != nil {
			t.Fatalf("creating the isolated results fixture failed: %v", err)
		}
	}
	reference := publishedDatabaseResult(t, fixture, input, "public", read)
	results, err := db.RunQuery(t.Context(), read, []any{0}, QueryOptions{MaxRows: 1})
	if err != nil || results.RowCount != 2 || !results.Truncated || len(results.Rows) != 1 || results.Rows[0]["flag"] != "go-published" {
		t.Fatal("Go did not read the published update with the expected row cap")
	}
	assertPublishedDatabaseResult(t, db, "public", results, reference)
}

func publishedDatabaseFixture(t *testing.T) string {
	t.Helper()
	fixture := os.Getenv("MOLECULE_TEST_REMOTE_DATABASE_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the published remote database driver")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure the absolute path of the published database driver")
	}
	return fixture
}

func publishedDatabaseResult(t *testing.T, fixture string, input Connection, schema, query string) []byte {
	t.Helper()
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedRemoteDatabase)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REMOTE_FIXTURE_URL=" + input.URL,
		"GO_REMOTE_ENGINE=" + string(input.Type), "GO_REMOTE_SCHEMA=" + schema, "GO_REMOTE_READ=" + query}
	reference, err := command.Output()
	if err != nil {
		t.Fatal("the published remote database driver failed its live contract")
	}
	return reference
}

func assertPublishedDatabaseResult(t *testing.T, db DB, schema string, results QueryResult, reference []byte) {
	t.Helper()
	const table = "go_remote_results"
	schemas, err := db.ListSchemas(t.Context())
	if err != nil {
		t.Fatal("Go could not list the live fixture schemas")
	}
	listed := false
	for _, candidate := range schemas {
		listed = listed || candidate.Name == schema
	}
	if !listed {
		t.Fatal("Go omitted the live fixture schema")
	}
	tables, err := db.ListTables(t.Context(), schema)
	if err != nil {
		t.Fatal("Go could not list the live fixture tables")
	}
	columns, err := db.DescribeTable(t.Context(), schema, table)
	if err != nil {
		t.Fatal("Go could not describe the live fixture table")
	}
	results.ExecutionTimeMs = 0
	var wire any
	if err := json.Unmarshal(reference, &wire); err != nil {
		t.Fatal("the published results were not valid JSON")
	}
	native, err := json.Marshal(map[string]any{"result": results, "tables": tables, "schema": columns})
	if err != nil {
		t.Fatal("the Go query results were not JSON encodable")
	}
	var goWire any
	if err := json.Unmarshal(native, &goWire); err != nil {
		t.Fatal("the Go query results were not valid JSON")
	}
	if !reflect.DeepEqual(goWire, wire) {
		t.Fatalf("query result differs between runtimes\nGo: %s\nTypeScript: %s", native, reference)
	}
}

const publishedRemoteDatabase = `
import assert from 'node:assert/strict';
import {dirname} from 'node:path';
import {connectRemote} from '@molecule/api-database-remote';
const input={type:process.env.GO_REMOTE_ENGINE,url:process.env.GO_REMOTE_FIXTURE_URL};
const policy=input.type==='sqlite'?{sqliteRoots:[dirname(input.url)]}:{allowPrivateNetworks:true};
const db=await connectRemote(input,{},policy);
try {
  const initial=await db.runQuery(process.env.GO_REMOTE_READ,[0]);
  assert.equal(initial.rows[0].flag,'go-native');
  assert.equal(initial.rows[1].flag,null);
  const placeholders=input.type==='postgresql'?['$1','$2']:['?','?'];
  const changed=await db.runQuery('UPDATE go_remote_results SET flag = '+placeholders[0]+' WHERE id = '+placeholders[1],['go-published',1]);
  assert.equal(changed.rowCount,1);
  const result=await db.runQuery(process.env.GO_REMOTE_READ,[0],{maxRows:1});
  result.executionTimeMs=0;
  const scope=process.env.GO_REMOTE_SCHEMA;
  assert.ok((await db.listSchemas()).some(entry=>entry.name===scope));
  const tables=await db.listTables(scope);
  const schema=await db.describeTable(scope,'go_remote_results');
  process.stdout.write(JSON.stringify({result,tables,schema}));
} finally {
  await db.disconnect();
}
`
