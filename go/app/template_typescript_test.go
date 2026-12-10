package app

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/template"
)

func TestPublishedTemplateServiceSharesPostgreSQL(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_TEMPLATE_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript template and database packages")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the TypeScript template fixture")
	}
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated template database")
	}
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceTemplate}})
	owner, ownerID := f.signup("go-template-shared-owner")
	outsider, outsiderID := f.signup("go-template-shared-outsider")
	const route = "/api/resource-templates"
	var original template.Template
	if json.Unmarshal(f.call(201, "POST", route, owner, `{"resourceType":"go-shared","slug":"go-native","name":"Go native","snapshot":{"name":"{{subject}}"},"isPublic":true}`).Body.Bytes(), &original) != nil || original.ID == "" {
		t.Fatal("Go did not write the public template fixture")
	}
	const script = `
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [dir,owner,outsider,id] = process.argv.slice(1);
const load = name => import(pathToFileURL(join(dir,'node_modules','@molecule',name,'dist','index.js')));
const {setPool,setStore} = await load('api-database');
const {createPool,createStore} = await load('api-database-postgresql');
const {getTemplateBySlug,createTemplate,updateTemplate,listTemplates,instantiateById} = await load('api-resource-template');
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
try {
  const shared = await getTemplateBySlug('go-shared','go-native');
  assert.equal(shared.id,id);
  assert.equal(shared.createdBy,owner);
  assert.deepEqual((await instantiateById(id,{subject:'go-node-value'})).payload,{name:'go-node-value'});
  const own = await createTemplate({resourceType:'go-shared',slug:'go-published',name:'Go reference',snapshot:{title:'go {{subject}}'},
     variables:[{name:'subject',defaultValue:'shared'}],createdBy:owner});
  const updated = await updateTemplate(own.id,{name:'Go updated reference'});
  assert.equal(updated.version,2);
  assert.equal(new Date(updated.updatedAt).toISOString(),new Date(own.updatedAt).toISOString());
  const visible = await listTemplates({resourceType:'go-shared',createdBy:owner,viewerId:outsider});
  assert.deepEqual(visible.data.map(row=>row.id),[id]);
  assert.deepEqual((await instantiateById(updated.id)).payload,{title:'go shared'});
  process.stdout.write(JSON.stringify({id:updated.id}));
} finally {
  await pool.end();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, reference, ownerID, outsiderID, original.ID)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	var result struct{ ID string }
	if err != nil || json.Unmarshal(output, &result) != nil || !isID(result.ID) {
		t.Fatal("the published template service did not finish the shared database fixture")
	}
	path := route + "/" + result.ID
	f.call(404, "GET", path, outsider, "")
	var rendered struct {
		Payload struct{ Title string }
	}
	if json.Unmarshal(f.call(200, "POST", path+"/instantiate", owner, `{}`).Body.Bytes(), &rendered) != nil || rendered.Payload.Title != "go shared" {
		t.Fatal("Go could not instantiate the template written by the TypeScript package")
	}
	var edited template.Template
	if json.Unmarshal(f.call(200, "PATCH", path, owner, `{"name":"Go native update"}`).Body.Bytes(), &edited) != nil || edited.Version != 3 {
		t.Fatal("Go did not continue the version written by the published template service")
	}
}
