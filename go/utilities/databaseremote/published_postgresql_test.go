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
	fixture := os.Getenv("MOLECULE_TEST_REMOTE_DATABASE_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the published remote database driver")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure the absolute path of the published database driver")
	}
	address, err := url.Parse(dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("invalid isolated database fixture address")
	}
	address.RawQuery = "sslmode=disable"
	const read = `SELECT id, flag, active, amount, progress FROM go_remote_results WHERE id > $1 ORDER BY id`
	input := Connection{Type: PostgreSQL, URL: address.String()}
	db, err := Connect(t.Context(), input, Options{AllowPrivateNetworks: true})
	if err != nil {
		t.Fatal("could not open the isolated database from Go")
	}
	defer db.Disconnect()
	for _, statement := range []string{
		`CREATE TYPE go_remote_progress AS ENUM ('started','done')`,
		`CREATE TABLE go_remote_results (id INTEGER PRIMARY KEY, flag VARCHAR(60), active BOOLEAN, amount NUMERIC, progress go_remote_progress)`,
		`INSERT INTO go_remote_results VALUES (1, 'go-native', true, 12.34, 'done'), (2, NULL, false, 0, 'started')`,
	} {
		if _, err := db.RunQuery(t.Context(), statement, nil, QueryOptions{}); err != nil {
			t.Fatalf("creating the isolated results fixture failed: %v", err)
		}
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedRemotePostgreSQL)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REMOTE_FIXTURE_URL=" + address.String(), "GO_REMOTE_READ=" + read}
	reference, err := command.Output()
	if err != nil {
		t.Fatal("the published remote database driver failed its live contract")
	}
	results, err := db.RunQuery(t.Context(), read, []any{0}, QueryOptions{MaxRows: 1})
	if err != nil || results.RowCount != 2 || !results.Truncated || len(results.Rows) != 1 || results.Rows[0]["flag"] != "go-published" {
		t.Fatal("Go did not read the published update with the expected row cap")
	}
	results.ExecutionTimeMs = 0
	var wire any
	if err := json.Unmarshal(reference, &wire); err != nil {
		t.Fatal("the published results were not valid JSON")
	}
	native, err := json.Marshal(results)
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

const publishedRemotePostgreSQL = `
import assert from 'node:assert/strict';
import {connectRemote} from '@molecule/api-database-remote';
const input={type:'postgresql',url:process.env.GO_REMOTE_FIXTURE_URL};
const policy={allowPrivateNetworks:true};
const db=await connectRemote(input,{},policy);
try {
  const initial=await db.runQuery(process.env.GO_REMOTE_READ,[0]);
  assert.equal(initial.rows[0].flag,'go-native');
  assert.equal(initial.rows[1].flag,null);
  const changed=await db.runQuery('UPDATE go_remote_results SET flag = $1 WHERE id = $2',['go-published',1]);
  assert.equal(changed.rowCount,1);
  const result=await db.runQuery(process.env.GO_REMOTE_READ,[0],{maxRows:1});
  result.executionTimeMs=0;
  process.stdout.write(JSON.stringify(result));
} finally {
  await db.disconnect();
}
`
