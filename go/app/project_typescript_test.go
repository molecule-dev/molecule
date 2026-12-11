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
	"github.com/molecule-dev/molecule/go/resources/project"
)

func TestPublishedProjectHandlersSharePostgreSQL(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_PROJECT_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript project and database packages")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the TypeScript project fixture")
	}
	for _, origin := range []string{"typescript-schema", "go-schema"} {
		t.Run(origin, func(t *testing.T) {
			verifyPublishedProjectHandlers(t, reference, origin == "typescript-schema")
		})
	}
}

func verifyPublishedProjectHandlers(t *testing.T, reference string, publishedSchema bool) {
	t.Helper()
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated project database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if publishedSchema {
		schema, err := os.ReadFile(filepath.Join(reference, "node_modules", "@molecule", "api-resource-project", "src", "__setup__", "projects.sql"))
		if err != nil {
			t.Fatal("could not read the published project schema")
		}
		for _, sql := range []string{userSchema[0], string(schema)} {
			if _, err := pool.Exec(t.Context(), sql); err != nil {
				t.Fatal("could not initialize the published project schema")
			}
		}
	}
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceProject}})
	owner, ownerID := f.signup("go-project-reference-owner")
	outsider, outsiderID := f.signup("go-project-reference-outsider")
	const entry = "/api/projects"
	var created project.Project
	response := f.call(201, "POST", entry, owner, `{"name":"Go Shared Project","projectType":"api","packages":["go-original"],"productionRegion":"go-zone"}`)
	if json.Unmarshal(response.Body.Bytes(), &created) != nil || !isID(created.ID) {
		t.Fatal("Go could not create a project in the shared schema")
	}
	f.call(200, "PATCH", entry+"/"+created.ID, owner, `{"settings":{"theme":"go-dark"},"envVars":{"GO_FIRST":"go-fixture"}}`)
	const script = `
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [directory,owner,outsider,id] = process.argv.slice(1);
const load = name => import(pathToFileURL(join(directory,'node_modules','@molecule',name,'dist','index.js')));
const {setPool,setStore} = await load('api-database');
const {createPool,createStore} = await load('api-database-postgresql');
const {requestHandlerMap: handlers} = await load('api-resource-project');
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
const call = async (name, userId, projectId, body = {}) => {
  const req = {body,params:{id:projectId}};
  const result = {status:200};
  const res = {locals:userId ? {session:{userId}} : {},
    status(code) { result.status = code; return this; },
    json(value) { result.body = value; },
    end() {}};
  if (projectId) {
    let allowed = false;
    await handlers.authUser(req,res,() => { allowed = true; });
    if (!allowed) return result;
  }
  await handlers[name](req,res);
  return result;
};
try {
  const deniedRead = await call('read',outsider,id);
  const deniedUpdate = await call('update',outsider,id,{name:'Go Forged'});
  const deniedDelete = await call('del',outsider,id);
  for (const denied of [deniedRead,deniedUpdate,deniedDelete]) {
    assert.equal(denied.status,403);
    assert.equal(denied.body.errorKey,'project.error.forbidden');
  }
  const unauthorized = await call('read',null,id);
  assert.equal(unauthorized.status,401);
  const missingType = await call('create',owner,null,{name:'Go No Type'});
  const unsupportedType = await call('create',owner,null,{name:'Go Bad Type',projectType:'go-invalid'});
  assert.equal(missingType.status,400);
  assert.equal(unsupportedType.status,400);
  assert.deepEqual((await call('list',outsider)).body,[]);
  const shared = await call('read',owner,id);
  assert.equal(shared.status,200);
  assert.equal(shared.body.name,'Go Shared Project');
  assert.equal(shared.body.productionRegion,'go-zone');
  assert.deepEqual(shared.body.packages,['go-original']);
  const updated = await call('update',owner,id,{settings:{scale:2},envVars:{GO_SECOND:'go-second'},templateSlug:'go-template'});
  assert.equal(updated.status,200);
  assert.deepEqual(updated.body.settings,{theme:'go-dark',scale:2});
  assert.deepEqual(updated.body.envVars,{GO_FIRST:'go-fixture',GO_SECOND:'go-second'});
  const created = await call('create',owner,null,{name:'Go Shared Project',projectType:'app',packages:['go-reference']});
  assert.equal(created.status,201);
  assert.equal(created.body.slug,'go-shared-project-2');
  assert.ok(created.body.createdAt && created.body.updatedAt);
  assert.equal((await call('del',owner,id)).status,204);
  assert.deepEqual((await call('list',owner)).body.map(row=>row.id),[created.body.id]);
  process.stdout.write(JSON.stringify({id:created.body.id,project:created.body,
    errors:[unauthorized.body,deniedRead.body,missingType.body,unsupportedType.body]}));
} finally {
  await pool.end();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, reference, ownerID, outsiderID, created.ID)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	var result struct {
		ID      string
		Project map[string]any
		Errors  []map[string]any
	}
	if err != nil || json.Unmarshal(output, &result) != nil || !isID(result.ID) {
		t.Fatal("the published project handlers did not finish the shared database fixture")
	}
	f.call(403, "GET", entry+"/"+created.ID, owner, "")
	path := entry + "/" + result.ID
	responses := [][]byte{
		f.call(401, "GET", path, "", "").Body.Bytes(),
		f.call(403, "GET", path, outsider, "").Body.Bytes(),
		f.call(400, "POST", entry, owner, `{"name":"Go No Type"}`).Body.Bytes(),
		f.call(400, "POST", entry, owner, `{"name":"Go Bad Type","projectType":"go-invalid"}`).Body.Bytes(),
	}
	if len(result.Errors) != len(responses) {
		t.Fatal("the published project error fixture was incomplete")
	}
	for i, response := range responses {
		var object map[string]any
		if json.Unmarshal(response, &object) != nil || !reflect.DeepEqual(object, result.Errors[i]) {
			t.Fatalf("Go project error %d differed from the published HTTP body", i+1)
		}
	}
	goProject := f.call(200, "GET", path, owner, "").Body.Bytes()
	var wire map[string]any
	if json.Unmarshal(goProject, &wire) != nil || !reflect.DeepEqual(wire, result.Project) {
		t.Fatal("Go project reads differed from the published row representation")
	}
	var published project.Project
	if json.Unmarshal(goProject, &published) != nil ||
		published.Slug != "go-shared-project-2" || published.CreatedAt == "" ||
		len(published.Packages) != 1 || published.Packages[0] != "go-reference" {
		t.Fatal("Go could not read the project created by the published handlers")
	}
	f.call(200, "PATCH", path, owner, `{"settings":{"model":"go-model"}}`)
	f.call(204, "DELETE", path, owner, "")
	f.call(403, "GET", path, owner, "")
}
