package app

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/medication"
)

func TestPublishedTypeScriptMedicationSharedPostgreSQL(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_MEDICATION_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published TypeScript medication resource")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the published TypeScript reference")
	}
	for _, schema := range []string{"legacy-go-schema", "published-schema"} {
		t.Run(schema, func(t *testing.T) { verifyPublishedMedication(t, reference, schema == "published-schema") })
	}
}

func verifyPublishedMedication(t *testing.T, reference string, publishedSchema bool) {
	t.Helper()
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated PostgreSQL medication database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if publishedSchema {
		schema := filepath.Join(reference, "node_modules", "@molecule", "api-resource-medication", "src", "__setup__", "medications.sql")
		ddl, err := os.ReadFile(schema)
		if err != nil {
			t.Fatal("could not read the published medication schema")
		}
		if _, err := pool.Exec(t.Context(), string(ddl)); err != nil {
			t.Fatal("could not initialize the published medication schema")
		}
	} else {
		for _, statement := range medicationSchema(pool) {
			if _, err := pool.Exec(t.Context(), strings.ReplaceAll(statement, generatedUUIDDefault(pool), "")); err != nil {
				t.Fatal("could not initialize the legacy Go medication schema")
			}
		}
	}
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceMedication}})
	defaults, err := pool.Query(t.Context(), `SELECT count(*) FROM information_schema.columns
		WHERE table_schema = current_schema() AND table_name IN ('medications','medication_logs')
		AND column_name='id' AND column_default='gen_random_uuid()'`)
	if err != nil || len(defaults.Values) != 1 || defaults.Values[0][0] != int64(2) {
		t.Fatal("the shared medication schema lacked UUID defaults after migration")
	}
	const root = "/api/medications"
	token, owner := fixture.signup("go-medication-reference-owner")
	outsiderToken, outsider := fixture.signup("go-medication-reference-outsider")
	created := fixture.call(201, "POST", root, token,
		`{"name":"Go interoperability schedule","dosage":"go-synthetic","times_of_day":["08:00","20:00"],"frequency":"twice_daily","start_date":"2026-12-05","end_date":"2026-12-09"}`)
	var original medication.Medication
	if err := json.Unmarshal(created.Body.Bytes(), &original); err != nil || original.ID == "" {
		t.Fatal("Go did not create the scoped test schedule")
	}
	originalPath := root + "/" + original.ID
	fixture.call(201, "POST", originalPath+"/logs", token, `{"taken_at":"2026-12-07T10:00:00Z","status":"taken"}`)
	const program = `
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const [dir, owner, outsider, original] = process.argv.slice(1);
const require = createRequire(join(dir, 'package.json'));
const express = require('express');
const load = name => import(pathToFileURL(join(dir, 'node_modules', '@molecule', name, 'dist', 'index.js')));
const { setPool, setStore } = await load('api-database');
const { createPool, createStore } = await load('api-database-postgresql');
const { createMedicationRouter } = await load('api-resource-medication');
const pool = createPool({ connectionString: process.env.GO_REFERENCE_DATABASE_URL });
setPool(pool);
setStore(createStore(pool));
const app = express();
app.use(express.json(), (req, res, next) => {
  const fixture = req.get('X-Go-Fixture-Owner');
  if (fixture === 'owner') res.locals.session = { userId: owner };
  if (fixture === 'outsider') res.locals.session = { userId: outsider };
  next();
});
const root = '/api/medications';
app.use(root, createMedicationRouter());
const server = app.listen(0, '127.0.0.1');
try {
  await once(server, 'listening');
  const call = async (status, method, path, body, actor = 'owner') => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + root + path, {
      method,
      headers: {'Content-Type': 'application/json', 'X-Go-Fixture-Owner': actor},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status);
    return status === 204 ? undefined : response.json();
  };
  const path = '/' + original;
  const unauthorized = await call(401, 'GET', '', undefined, 'anonymous');
  const notFound = await call(404, 'GET', path, undefined, 'outsider');
  await call(404, 'PUT', path, {is_active: false}, 'outsider');
  const before = await call(200, 'GET', path);
  assert.equal(before.owner_id, owner);
  assert.equal(before.start_date, '2026-12-05T00:00:00.000Z');
  assert.equal(before.end_date, '2026-12-09T00:00:00.000Z');
  assert.deepEqual(before.times_of_day, ['08:00','20:00']);
  assert.equal((await call(200, 'GET', path + '/logs'))[0].status, 'taken');
  const updated = await call(200, 'PUT', path, {notes:'Go reference updated', is_active:false});
  assert.equal(updated.is_active, false);
  assert.equal(updated.notes, 'Go reference updated');
  const created = await call(201, 'POST', '', {name:'Go reference schedule', dosage:'go-synthetic', start_date:'2026-12-06', end_date:'2026-12-10'});
  assert.equal(created.frequency,'daily');
  assert.deepEqual(created.times_of_day,[]);
  assert.equal(created.start_date, '2026-12-06T00:00:00.000Z');
  assert.equal(created.end_date, '2026-12-10T00:00:00.000Z');
  const logged = await call(201, 'POST', '/' + created.id + '/logs',
    {status:'late',taken_at:'2026-12-07T16:00:00Z'});
  const bounds = '?from=2026-12-07T00%3A00%3A00Z&to=2026-12-07T23%3A59%3A59Z';
  assert.deepEqual(await call(200, 'GET', '/adherence' + bounds), {taken:1,total:2,rate:0.5});
  assert.equal((await call(200, 'GET', '')).length,2);
  const invalid = await call(400, 'POST', '', {name:[]});
  assert.equal(invalid.errors[0].code, 'invalid_type');
  await call(204, 'DELETE', path);
  process.stdout.write(JSON.stringify({id:created.id, created, logs:[logged], unauthorized, notFound, invalid}));
} finally {
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await pool.end();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, reference, owner, outsider, original.ID)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	if err != nil {
		t.Fatalf("published Express medication routes failed: %v", err)
	}
	var result struct {
		ID                                             string
		Created, Logs, Unauthorized, NotFound, Invalid json.RawMessage
	}
	if json.Unmarshal(output, &result) != nil || result.ID == "" {
		t.Fatal("published Express did not return the shared PostgreSQL rows")
	}
	referencePath := root + "/" + result.ID
	for _, check := range []struct {
		name string
		got  []byte
		want json.RawMessage
	}{
		{"deleted schedule", fixture.call(404, "GET", originalPath, token, "").Body.Bytes(), result.NotFound},
		{"foreign schedule", fixture.call(404, "GET", referencePath, outsiderToken, "").Body.Bytes(), result.NotFound},
		{"anonymous list", fixture.call(401, "GET", root, "", "").Body.Bytes(), result.Unauthorized},
		{"invalid schedule", fixture.call(400, "POST", root, token, `{"name":[]}`).Body.Bytes(), result.Invalid},
		{"schedule", fixture.call(200, "GET", referencePath, token, "").Body.Bytes(), result.Created},
		{"dose logs", fixture.call(200, "GET", referencePath+"/logs", token, "").Body.Bytes(), result.Logs},
	} {
		var actual, expected any
		if json.Unmarshal(check.got, &actual) != nil || json.Unmarshal(check.want, &expected) != nil || !reflect.DeepEqual(actual, expected) {
			t.Fatalf("Go and Express returned different response JSON for %s", check.name)
		}
	}
	if response := fixture.call(200, "GET", root+"/adherence?from=2026-12-07&to=2026-12-08", token, ""); response.Body.String() != `{"taken":0,"total":1,"rate":0}` {
		t.Fatal("Go adherence did not reflect the shared deletion and cascade")
	}
	fixture.call(204, "DELETE", referencePath, token, "")
}
