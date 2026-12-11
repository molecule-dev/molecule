package app

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/thread"
)

func TestPublishedThreadsSharePostgreSQL(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_THREAD_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript thread and database providers")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the published thread provider")
	}
	for _, schema := range []string{"Go", "Published"} {
		t.Run(schema, func(t *testing.T) { verifyPublishedThreads(t, fixture, schema == "Published") })
	}
}

func verifyPublishedThreads(t *testing.T, fixture string, publishedSchema bool) {
	t.Helper()
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated thread database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if publishedSchema {
		file := filepath.Join(fixture, "node_modules", "@molecule", "api-resource-thread", "src", "__setup__", "threads.sql")
		ddl, err := os.ReadFile(file)
		if err != nil {
			t.Fatal("could not read the published thread schema")
		}
		if _, err := pool.Exec(t.Context(), string(ddl)); err != nil {
			t.Fatal("could not initialize the published thread schema")
		}
	}
	app := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceThread}})
	ownerToken, owner := app.signup("go-threads-reference-owner")
	otherToken, other := app.signup("go-threads-reference-other")
	const route = "/api/threads"
	var native thread.Thread
	if json.Unmarshal(app.call(201, "POST", route, ownerToken,
		`{"title":"Go shared thread","resourceType":"go-fixture","resourceId":"go-reference"}`).Body.Bytes(), &native) != nil || !isID(native.ID) {
		t.Fatal("Go could not create the shared thread")
	}
	path := route + "/" + native.ID
	var message thread.Message
	if json.Unmarshal(app.call(201, "POST", path+"/messages", ownerToken, `{"body":"Go first message"}`).Body.Bytes(), &message) != nil || !isID(message.ID) {
		t.Fatal("Go could not create the first shared message")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedThreadsProgram, owner, other, native.ID, message.ID)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	if err != nil {
		t.Fatal("the published thread provider could not exercise the shared database")
	}
	var reference struct {
		Foreign  thread.Thread
		Added    thread.Message
		Edited   thread.Message
		Messages thread.Page[thread.Message]
		Filtered thread.Page[thread.Thread]
		Errors   []map[string]any
	}
	if json.Unmarshal(output, &reference) != nil || !isID(reference.Foreign.ID) || !isID(reference.Added.ID) || len(reference.Errors) != 4 {
		t.Fatal("the published thread provider returned an invalid result")
	}
	for index, body := range [][]byte{
		app.call(401, "GET", route, "", "").Body.Bytes(),
		app.call(404, "GET", path, otherToken, "").Body.Bytes(),
		app.call(400, "POST", route, ownerToken, `{"title":null}`).Body.Bytes(),
		app.call(404, "POST", path+"/messages", ownerToken, `{"body":"Go closed-thread message"}`).Body.Bytes(),
	} {
		var actual map[string]any
		if json.Unmarshal(body, &actual) != nil || !reflect.DeepEqual(actual, reference.Errors[index]) {
			t.Fatalf("thread HTTP error response %d differed from the published contract", index+1)
		}
	}
	var page thread.Page[thread.Message]
	if json.Unmarshal(app.call(200, "GET", path+"/messages?offset=0&limit=5", ownerToken, "").Body.Bytes(), &page) != nil ||
		page.Total != 2 || page.Limit != 5 || len(page.Data) != 2 || !reflect.DeepEqual(page.Data, []thread.Message{reference.Edited, reference.Added}) {
		t.Fatal("Go did not read the published writes with the original message order")
	}
	if json.Unmarshal(app.call(200, "GET", path+"/messages?offset=-2&limit=999items", ownerToken, "").Body.Bytes(), &page) != nil ||
		!reflect.DeepEqual(page, reference.Messages) {
		t.Fatal("Go did not match the published message pagination bounds and envelope")
	}
	var filtered thread.Page[thread.Thread]
	if json.Unmarshal(app.call(200, "GET", route+"?resourceId=&limit=1item", ownerToken, "").Body.Bytes(), &filtered) != nil ||
		!reflect.DeepEqual(filtered, reference.Filtered) {
		t.Fatal("Go did not distinguish an empty filter from an omitted filter")
	}
	var unread struct{ Count int }
	if json.Unmarshal(app.call(200, "GET", route+"/unread", ownerToken, "").Body.Bytes(), &unread) != nil || unread.Count != 0 {
		t.Fatal("Go did not honor the published read cursor")
	}
	app.call(204, "POST", path+"/read", ownerToken, fmt.Sprintf(`{"lastReadMessageId":%q}`, reference.Edited.ID))
	if json.Unmarshal(app.call(200, "GET", route+"/unread", ownerToken, "").Body.Bytes(), &unread) != nil || unread.Count != 1 {
		t.Fatal("Go did not match the published behavior when the user marked an earlier message read")
	}
	foreignPath := route + "/" + reference.Foreign.ID
	var foreign thread.Thread
	if json.Unmarshal(app.call(200, "GET", foreignPath, ownerToken, "").Body.Bytes(), &foreign) != nil || !reflect.DeepEqual(foreign, reference.Foreign) {
		t.Fatal("Go read a different thread from the published provider's persisted version")
	}
	app.call(404, "POST", foreignPath+"/read", ownerToken, fmt.Sprintf(`{"lastReadMessageId":%q}`, reference.Added.ID))
	app.call(204, "DELETE", route+"/messages/"+reference.Added.ID, ownerToken, "")
	app.call(204, "DELETE", path, ownerToken, "")
	app.call(404, "GET", path, ownerToken, "")
}

const publishedThreadsProgram = `
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {setPool,setStore} from '@molecule/api-database';
import {createPool,createStore} from '@molecule/api-database-postgresql';
import {requestHandlerMap,routes} from '@molecule/api-resource-thread';

const [owner,other,id,messageId] = process.argv.slice(1);
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
const app = express();
app.use(express.json(), (req,res,next)=>{
  const userId = req.get('X-Go-Fixture-User');
  if (userId) res.locals.session={userId};
  next();
});
for (const route of routes) app[route.method]('/api'+route.path,requestHandlerMap[route.handler]);
const server = app.listen(0,'127.0.0.1');
try {
  await once(server,'listening');
  const base = 'http://127.0.0.1:'+server.address().port+'/api/threads';
  const call = async(method,path,user,status,body)=>{
    const headers={'Content-Type':'application/json'};
    if (user) headers['X-Go-Fixture-User']=user;
    const response=await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
    assert.equal(response.status,status,method+' '+path);
    return status===204?undefined:response.json();
  };
  const path='/'+id;
  const native=await call('GET',path,owner,200);
  assert.equal(native.creatorId,owner);
  assert.equal(native.resourceId,'go-reference');
  assert.equal((await call('GET',path+'/messages',owner,200)).data[0].id,messageId);
  const errors=[
    await call('GET','',null,401),
    await call('GET',path,other,404),
    await call('POST','',owner,400,{title:null}),
  ];
  assert.deepEqual(await call('GET','/unread',owner,200),{count:1});
  const added=await call('POST',path+'/messages',owner,201,{body:'Go published message'});
  const edited=await call('PUT','/messages/'+messageId,owner,200,{body:'Go published edit'});
  assert.equal(edited.id,messageId);
  assert.notEqual(edited.editedAt,null);
  await call('POST',path+'/read',owner,204,{lastReadMessageId:added.id});
  assert.deepEqual(await call('GET','/unread',owner,200),{count:0});
  await call('POST',path+'/read',owner,204,{lastReadMessageId:messageId});
  assert.deepEqual(await call('GET','/unread',owner,200),{count:1});
  await call('POST',path+'/read',owner,204,{lastReadMessageId:added.id});
  const closed=await call('PATCH',path,owner,200,{closed:true});
  assert.equal(closed.closed,true);
  errors.push(await call('POST',path+'/messages',owner,404,{body:'Go closed-thread message'}));
  const foreign=await call('POST','',owner,201,{title:' '});
  assert.equal(foreign.title,' ');
  assert.deepEqual((await call('GET','?closed=true&limit=1',owner,200)).data,[closed]);
  const messages=await call('GET',path+'/messages?offset=-2&limit=999items',owner,200);
  const filtered=await call('GET','?resourceId=&limit=1item',owner,200);
  process.stdout.write(JSON.stringify({foreign,added,edited,errors,messages,filtered}));
} finally {
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  await pool.end();
}
`
