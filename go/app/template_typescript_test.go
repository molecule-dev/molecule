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

func TestPublishedTemplateHTTP(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_TEMPLATE_HTTP_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript template HTTP provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the TypeScript template HTTP fixture")
	}
	for _, schema := range []string{"Go", "Published"} {
		t.Run(schema, func(t *testing.T) {
			verifyPublishedTemplateHTTP(t, reference, schema == "Published")
		})
	}
}

func verifyPublishedTemplateHTTP(t *testing.T, reference string, publishedSchema bool) {
	t.Helper()
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated template HTTP database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if publishedSchema {
		file := filepath.Join(reference, "node_modules", "@molecule", "api-resource-template", "src", "__setup__", "resource-templates.sql")
		ddl, err := os.ReadFile(file)
		if err != nil {
			t.Fatal("could not read the published template schema")
		}
		if _, err := pool.Exec(t.Context(), string(ddl)); err != nil {
			t.Fatal("could not initialize the published template schema")
		}
	}
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceTemplate}})
	owner, ownerID := f.signup("go-template-wire-owner")
	outsider, outsiderID := f.signup("go-template-wire-outsider")
	const route = "/api/resource-templates"
	const create = `{"resourceType":"go-wire","slug":"go-native","name":"Go native","snapshot":{"name":"{{subject}}","enabled":"{{enabled}}","empty":"{{empty}}"},"variables":[{"name":"subject","defaultValue":"go-default"},{"name":"empty","defaultValue":null,"required":true}],"tags":["go-tag"]}`
	var original template.Template
	if json.Unmarshal(f.call(201, "POST", route, owner, create).Body.Bytes(), &original) != nil || !isID(original.ID) {
		t.Fatal("Go did not create the private template HTTP fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedTemplateHTTP, ownerID, outsiderID, original.ID)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn, "GO_TEMPLATE_CREATE=" + create}
	output, err := command.Output()
	var result struct {
		Created   template.Template
		DeletedID string
		Responses []json.RawMessage
	}
	if err != nil || json.Unmarshal(output, &result) != nil || !isID(result.Created.ID) || !isID(result.DeletedID) {
		t.Fatal("published template HTTP verification did not finish")
	}
	path := route + "/" + original.ID
	compare := func(body []byte, ref json.RawMessage, name string) {
		t.Helper()
		var actual, expected any
		if json.Unmarshal(body, &actual) != nil || json.Unmarshal(ref, &expected) != nil || !reflect.DeepEqual(actual, expected) {
			t.Fatalf("template HTTP response for %s differs from the published contract", name)
		}
	}
	for index, call := range []struct {
		name, method, path, actor, body string
		status                          int
	}{
		{"unauthorized list", "GET", route, "", "", 401},
		{"private read", "GET", path, outsider, "", 404},
		{"private instantiation", "POST", path + "/instantiate", outsider, `{}`, 404},
		{"private update", "PATCH", path, outsider, `{"isPublic":true}`, 403},
		{"private delete", "DELETE", path, outsider, "", 403},
		{"duplicate creation", "POST", route, outsider, create, 409},
		{"invalid creation", "POST", route, owner, `{"resourceType":"go-wire","slug":"Bad","name":"","snapshot":{}}`, 400},
		{"invalid instantiation", "POST", path + "/instantiate", owner, `{"variables":{"enabled":[]}}`, 400},
		{"template variables", "POST", path + "/instantiate", owner, `{"variables":{"enabled":false}}`, 200},
		{"filtered public list", "GET", route + "?tags=go-other,go-tag&resourceType=go-wire&limit=999items&publicOnly=1", outsider, "", 200},
		{"owner list combines private and public", "GET", route + "?resourceType=go-wire&tags=go-tag&tags=go-other", owner, "", 200},
		{"empty creator filter shows public rows", "GET", route + "?resourceType=go-wire&createdBy=", owner, "", 200},
		{"negative offset follows the published slice", "GET", route + "?resourceType=go-wire&limit=2&offset=-1", owner, "", 200},
	} {
		if index >= len(result.Responses) {
			t.Fatalf("missing published template HTTP response for %s", call.name)
		}
		compare(f.call(call.status, call.method, call.path, call.actor, call.body).Body.Bytes(), result.Responses[index], call.name)
	}
	fresh := route + "/" + result.Created.ID
	got := f.call(200, "GET", fresh, outsider, "").Body.Bytes()
	created, err := json.Marshal(result.Created)
	if err != nil {
		t.Fatal("failed to encode the published resource")
	}
	compare(got, created, "published create persisted for Go")
	var renamed template.Template
	if json.Unmarshal(f.call(200, "PATCH", fresh, owner, `{"name":"Go update"}`).Body.Bytes(), &renamed) != nil ||
		renamed.Version != 3 || renamed.UpdatedAt != result.Created.UpdatedAt {
		t.Fatal("Go did not continue the published version or kept a different timestamp")
	}
	f.call(204, "DELETE", fresh, owner, "")
	f.call(404, "GET", fresh, outsider, "")
	f.call(404, "GET", route+"/"+result.DeletedID, owner, "")
}

const publishedTemplateHTTP = `
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {setPool,setStore} from '@molecule/api-database';
import {createPool,createStore} from '@molecule/api-database-postgresql';
import {authenticateResourceRoute} from '@molecule/api-resource';
import {requestHandlerMap,routes} from '@molecule/api-resource-template';
const [owner,outsider,id] = process.argv.slice(1);
const create=JSON.parse(process.env.GO_TEMPLATE_CREATE);
const pool=createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
const app=express();
app.use(express.json(),(req,res,next)=>{
  const userId=req.get('X-Go-Fixture-User');
  if(userId) res.locals.session={userId};
  next();
});
const middleware={authenticate:authenticateResourceRoute};
for(const route of routes) app[route.method]('/api'+route.path,...route.middlewares.map(name=>middleware[name]),requestHandlerMap[route.handler]);
const server=app.listen(0,'127.0.0.1');
try {
  await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port+'/api/resource-templates';
  const call=async(method,path,user,status,body)=>{
    const headers={'Content-Type':'application/json'};
    if(user) headers['X-Go-Fixture-User']=user;
    const response=await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
    assert.equal(response.status,status,method+' '+path);
    return status===204?undefined:response.json();
  };
  const path='/'+id;
  assert.equal((await call('GET',path,owner,200)).createdBy,owner);
  const created=await call('POST','',owner,201,{...create,slug:'go-reference',isPublic:true});
  assert.equal(created.version,1);
  const changed=await call('PATCH','/'+created.id,owner,200,{name:'Go published update'});
  assert.equal(changed.version,2);
  const removable=await call('POST','',owner,201,{...create,slug:'go-deletable'});
  await call('DELETE','/'+removable.id,owner,204);
  await call('GET','/'+removable.id,owner,404);
  const responses=[
    await call('GET','',null,401),
    await call('GET',path,outsider,404),
    await call('POST',path+'/instantiate',outsider,404,{}),
    await call('PATCH',path,outsider,403,{isPublic:true}),
    await call('DELETE',path,outsider,403),
    await call('POST','',outsider,409,create),
    await call('POST','',owner,400,{resourceType:'go-wire',slug:'Bad',name:'',snapshot:{}}),
    await call('POST',path+'/instantiate',owner,400,{variables:{enabled:[]}}),
    await call('POST',path+'/instantiate',owner,200,{variables:{enabled:false}}),
    await call('GET','?tags=go-other,go-tag&resourceType=go-wire&limit=999items&publicOnly=1',outsider,200),
    await call('GET','?resourceType=go-wire&tags=go-tag&tags=go-other',owner,200),
    await call('GET','?resourceType=go-wire&createdBy=',owner,200),
    await call('GET','?resourceType=go-wire&limit=2&offset=-1',owner,200),
  ];
  process.stdout.write(JSON.stringify({created:changed,responses,deletedID:removable.id}));
} finally {
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  await pool.end();
}
`
