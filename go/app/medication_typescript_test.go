package app

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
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
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated PostgreSQL medication database")
	}
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceMedication}})
	const root = "/api/medications"
	token, owner := fixture.signup("go-medication-reference-owner")
	_, outsider := fixture.signup("go-medication-reference-outsider")
	created := fixture.call(201, "POST", root, token,
		`{"name":"Go interoperability schedule","dosage":"go-synthetic","times_of_day":["08:00","20:00"],"frequency":"twice_daily"}`)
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
  await call(401, 'GET', '', undefined, 'anonymous');
  await call(404, 'GET', path, undefined, 'outsider');
  await call(404, 'PUT', path, {is_active: false}, 'outsider');
  const before = await call(200, 'GET', path);
  assert.equal(before.owner_id, owner);
  assert.deepEqual(before.times_of_day, ['08:00','20:00']);
  assert.equal((await call(200, 'GET', path + '/logs'))[0].status, 'taken');
  const updated = await call(200, 'PUT', path, {notes:'Go reference updated', is_active:false});
  assert.equal(updated.is_active, false);
  const created = await call(201, 'POST', '', {name:'Go reference schedule', dosage:'go-synthetic'});
  assert.equal(created.frequency,'daily');
  assert.deepEqual(created.times_of_day,[]);
  const logged = await call(201, 'POST', '/' + created.id + '/logs',
    {status:'late',taken_at:'2026-12-07T16:00:00Z'});
  const bounds = '?from=2026-12-07T00%3A00%3A00Z&to=2026-12-07T23%3A59%3A59Z';
  assert.deepEqual(await call(200, 'GET', '/adherence' + bounds), {taken:1,total:2,rate:0.5});
  assert.equal((await call(200, 'GET', '')).length,2);
  assert.equal((await call(400, 'POST', '', {name:[] })).errors[0].code,'invalid_type');
  await call(204, 'DELETE', path);
  process.stdout.write(JSON.stringify({created, logged, updated}));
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
		Created medication.Medication
		Logged  medication.Log
		Updated medication.Medication
	}
	if json.Unmarshal(output, &result) != nil || result.Created.ID == "" || result.Logged.ID == "" ||
		result.Updated.Notes == nil || *result.Updated.Notes != "Go reference updated" {
		t.Fatal("published Express did not return the shared PostgreSQL rows")
	}
	fixture.call(404, "GET", originalPath, token, "")
	referencePath := root + "/" + result.Created.ID
	var persisted medication.Medication
	if json.Unmarshal(fixture.call(200, "GET", referencePath, token, "").Body.Bytes(), &persisted) != nil ||
		!reflect.DeepEqual(persisted, result.Created) {
		t.Fatal("Go and Express returned different shapes for the same schedule")
	}
	var logs []medication.Log
	if json.Unmarshal(fixture.call(200, "GET", referencePath+"/logs", token, "").Body.Bytes(), &logs) != nil ||
		len(logs) != 1 || !reflect.DeepEqual(logs[0], result.Logged) {
		t.Fatal("Go and Express returned different shapes for the same dose log")
	}
	if response := fixture.call(200, "GET", root+"/adherence?from=2026-12-07&to=2026-12-08", token, ""); response.Body.String() != `{"taken":0,"total":1,"rate":0}` {
		t.Fatal("Go adherence did not reflect the shared deletion and cascade")
	}
	fixture.call(204, "DELETE", referencePath, token, "")
}
