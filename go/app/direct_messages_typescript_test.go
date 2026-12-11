package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/message"
)

func TestPublishedDirectMessagesSharePostgreSQL(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_MESSAGE_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript message and database providers")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the published message provider")
	}
	for _, schema := range []string{"Go", "Published"} {
		t.Run(schema, func(t *testing.T) { verifyPublishedDirectMessages(t, fixture, schema == "Published") })
	}
}

func verifyPublishedDirectMessages(t *testing.T, fixture string, publishedSchema bool) {
	t.Helper()
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated direct message database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if publishedSchema {
		file := filepath.Join(fixture, "node_modules", "@molecule", "api-resource-message", "src", "__setup__", "messages.sql")
		ddl, err := os.ReadFile(file)
		if err != nil {
			t.Fatal("could not read the published message schema")
		}
		if _, err := pool.Exec(t.Context(), string(ddl)); err != nil {
			t.Fatal("could not initialize the published message schema")
		}
	}
	app := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceMessage}})
	firstToken, first := app.signup("go-messages-reference-first")
	secondToken, second := app.signup("go-messages-reference-second")
	outsiderToken, outsider := app.signup("go-messages-reference-outsider")
	const route = "/api/message-threads"
	var native message.Thread
	if json.Unmarshal(app.call(201, "POST", route, firstToken, fmt.Sprintf(`{"participantId":%q}`, second)).Body.Bytes(), &native) != nil || !isID(native.ID) {
		t.Fatal("Go could not create the shared direct message thread")
	}
	path := route + "/" + native.ID
	var sent message.Message
	if json.Unmarshal(app.call(201, "POST", path+"/messages", firstToken,
		`{"body":"Go first direct message","attachments":[{"url":"https://example.test/go-native.png","mime":"image/png"}]}`).Body.Bytes(), &sent) != nil || !isID(sent.ID) {
		t.Fatal("Go could not send the first shared message")
	}
	var paginationThread message.Thread
	if json.Unmarshal(app.call(201, "POST", route, firstToken, fmt.Sprintf(`{"participantId":%q}`, outsider)).Body.Bytes(), &paginationThread) != nil || !isID(paginationThread.ID) {
		t.Fatal("Go could not create the shared pagination thread")
	}
	seedDirectMessagePages(t, pool, first, paginationThread.ID)
	cursors := []string{"2026-12-07T00:01Z", "2026-12-07T01:01+0100", "2026-12-07t01:01:00+0100", "2026-12-07T00:00:59.999999999Z",
		"2026-12-07T00:01", "2026-12-07T02:01:00.001", "2026-12", "2026"}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	args := append([]string{"--input-type=module", "--eval", publishedDirectMessagesProgram, first, second, outsider, native.ID, sent.ID}, cursors...)
	command := exec.CommandContext(ctx, "node", args...)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
	if zone, configured := os.LookupEnv("TZ"); configured {
		command.Env = append(command.Env, "TZ="+zone)
	}
	output, err := command.Output()
	if err != nil {
		t.Fatal("the published direct message provider could not exercise the shared database")
	}
	var reference struct {
		Foreign        message.Thread
		Reply          message.Message
		Page           message.MessagePage
		Errors         []map[string]any
		CappedThreads  message.ThreadPage
		CappedMessages message.MessagePage
		CursorPages    []message.MessagePage
	}
	if json.Unmarshal(output, &reference) != nil || reference.Foreign.ID != paginationThread.ID || !isID(reference.Reply.ID) ||
		len(reference.Errors) != 4 || len(reference.CursorPages) != len(cursors) {
		t.Fatal("the published direct message provider returned an invalid result")
	}
	for index, body := range [][]byte{
		app.call(401, "GET", route, "", "").Body.Bytes(),
		app.call(403, "GET", path+"/messages", outsiderToken, "").Body.Bytes(),
		app.call(400, "GET", path+"/messages?before=go-bad-time", firstToken, "").Body.Bytes(),
		app.call(404, "PATCH", route+"/messages/"+sent.ID, secondToken, `{"body":"Go forbidden edit"}`).Body.Bytes(),
	} {
		var actual map[string]any
		if json.Unmarshal(body, &actual) != nil || !reflect.DeepEqual(actual, reference.Errors[index]) {
			t.Fatalf("message HTTP error response %d differed from the published contract", index+1)
		}
	}
	var page message.MessagePage
	if json.Unmarshal(app.call(200, "GET", path+"/messages?limit=999messages", firstToken, "").Body.Bytes(), &page) != nil || !reflect.DeepEqual(page, reference.Page) {
		t.Fatal("Go did not read the published reply and deleted message in the same order and envelope")
	}
	if json.Unmarshal(app.call(200, "GET", path+"/messages?before="+url.QueryEscape(reference.Reply.CreatedAt), firstToken, "").Body.Bytes(), &page) != nil ||
		len(page.Data) != 1 || page.Data[0].ID != sent.ID || page.Data[0].DeletedAt == nil || page.Data[0].Body != "" || len(page.Data[0].Attachments) != 0 {
		t.Fatal("Go did not honor the cursor or preserve the published tombstone")
	}
	var unread struct{ UnreadCount int }
	if json.Unmarshal(app.call(200, "GET", route+"/unread-count", secondToken, "").Body.Bytes(), &unread) != nil || unread.UnreadCount != 0 {
		t.Fatal("Go did not honor the published read receipt")
	}
	var foreign message.Thread
	if json.Unmarshal(app.call(200, "GET", route+"/"+reference.Foreign.ID, outsiderToken, "").Body.Bytes(), &foreign) != nil ||
		!reflect.DeepEqual(foreign, reference.Foreign) {
		t.Fatal("Go read a different conversation from the published provider's persisted version")
	}
	threads, messages := assertDirectMessagePages(t, app, firstToken, paginationThread.ID)
	if !reflect.DeepEqual(threads, reference.CappedThreads) || !reflect.DeepEqual(messages, reference.CappedMessages) {
		t.Fatal("Go and the published resource disagreed on paginated rows or legacy attachments")
	}
	for index, cursor := range cursors {
		body := app.call(200, "GET", route+"/"+paginationThread.ID+"/messages?limit=2&before="+url.QueryEscape(cursor), firstToken, "").Body.Bytes()
		if json.Unmarshal(body, &page) != nil || !reflect.DeepEqual(page, reference.CursorPages[index]) {
			t.Fatalf("direct messages returned a different published page with cursor %q", cursor)
		}
	}
}

const publishedDirectMessagesProgram = `
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {setPool,setStore} from '@molecule/api-database';
import {createPool,createStore} from '@molecule/api-database-postgresql';
import {requestHandlerMap,routes} from '@molecule/api-resource-message';

const [first,second,outsider,id,sentId,...cursors] = process.argv.slice(1);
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
  const base = 'http://127.0.0.1:'+server.address().port+'/api/message-threads';
  const call = async(method,path,user,status,body)=>{
    const headers={'Content-Type':'application/json'};
    if (user) headers['X-Go-Fixture-User']=user;
    const response=await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
    assert.equal(response.status,status,method+' '+path);
    return status===204?undefined:response.json();
  };
  const path='/'+id;
  const existing=await call('POST','',second,201,{participantId:first});
  assert.equal(existing.id,id);
  const {data:[sent]}=await call('GET',path+'/messages',second,200);
  assert.equal(sent.id,sentId);
  assert.equal(sent.attachments[0].url,'https://example.test/go-native.png');
  const errors=[
    await call('GET','',null,401),
    await call('GET',path+'/messages',outsider,403),
    await call('GET',path+'/messages?before=go-bad-time',first,400),
    await call('PATCH','/messages/'+sentId,second,404,{body:'Go forbidden edit'}),
  ];
  assert.deepEqual(await call('GET','/unread-count',second,200),{unreadCount:1});
  const reply=await call('POST',path+'/messages',second,201,{body:'Go published reply',attachments:[{url:'https://example.test/go-reference.png',mime:'image/png'}]});
  assert.equal(reply.attachments[0].mime,'image/png');
  await call('POST',path+'/read',second,204);
  await call('PATCH','/messages/'+sentId,first,200,{body:'Go published edit'});
  await call('DELETE','/messages/'+sentId,first,204);
  const page=await call('GET',path+'/messages?limit=999messages',first,200);
  assert.deepEqual(page.data.map(value=>value.id),[reply.id,sentId]);
  assert.equal(page.data[1].body,'');
  const foreign=await call('POST','',outsider,201,{participantId:first});
  const cappedThreads=await call('GET','?limit=500&offset=1',first,200);
  const cappedMessages=await call('GET','/'+foreign.id+'/messages?limit=500',first,200);
  assert.equal(cappedThreads.data.length,200);
  assert.equal(cappedMessages.data.length,200);
  assert.deepEqual(cappedMessages.data[0].attachments,[]);
  const cursorPages=[];
  for (const cursor of cursors) {
    cursorPages.push(await call('GET','/'+foreign.id+'/messages?limit=2&before='+encodeURIComponent(cursor),first,200));
  }
  process.stdout.write(JSON.stringify({foreign,reply,page,errors,cappedThreads,cappedMessages,cursorPages}));
} finally {
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  await pool.end();
}
`
