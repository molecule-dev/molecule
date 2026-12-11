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
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/aiconversation"
)

func TestPublishedConversationHistorySharesPostgreSQL(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_CONVERSATION_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned published conversation and database bonds")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the published conversation fixture")
	}
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the shared conversation database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	provider := conversationTestAI(func(_ context.Context, request ai.Chat, emit ai.Emit) error {
		if len(request.Messages) != 2 || request.Messages[1].Text == nil || *request.Messages[1].Text != "go-shared-prompt" {
			t.Error("Go did not forward the same conversation input to its provider")
		}
		for _, event := range []ai.Event{
			{Type: "text", Content: "go-shared-reply"},
			{Type: "tool_use", ID: "go-tool", Name: "go_lookup", Input: json.RawMessage(`{"query":"go-proof"}`)},
			{Type: "done", Usage: &ai.Usage{InputTokens: 5, OutputTokens: 2}},
		} {
			if err := emit(event); err != nil {
				return err
			}
		}
		return nil
	})
	f := newResourceFixture(t, Config{Database: pool, ChatProvider: provider, Resources: []Resource{ResourceUser, ResourceProject, ResourceAIConversation}})
	ownerToken, owner := f.signup("go-conversation-reference-owner")
	outsiderToken, outsider := f.signup("go-conversation-reference-outsider")
	project, legacy := conversationProject(f, ownerToken), uuid.New()
	path := "/api/projects/" + project + "/chat"
	store := pool.(database.Stores).DataStore()
	if _, err := store.Create(t.Context(), "conversations", database.Record{"id": legacy, "projectId": project,
		"messages": `"go-legacy-malformed"`, "aiContext": `[]`}); err != nil {
		t.Fatal("could not insert a legacy conversation into the shared schema")
	}
	if messages := conversationMessages(f, path, ownerToken); len(messages) != 0 {
		t.Fatal("Go did not normalize the legacy conversation history")
	}
	malformed := []string{
		`[]`, `{"Message":"go-wrong-field"}`, `{"message":7}`,
		`{"message":"go-wrong-model","model":true}`, `{"message":"go-null-attachments","attachments":null}`,
		`{"message":"go-null-entry","attachments":[null]}`,
		`{"message":"go-missing-mime","attachments":[{"MediaType":"image/png","data":"Z28="}]}`,
		`{"message":"go-invalid-filename","attachments":[{"mediaType":"image/png","data":"Z28=","filename":7}]}`,
	}
	malformedJSON, err := json.Marshal(malformed)
	if err != nil {
		t.Fatal(err)
	}
	const script = `
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {setProvider} from '@molecule/api-ai';
import {setPool,setStore} from '@molecule/api-database';
import {createPool,createStore} from '@molecule/api-database-postgresql';
import {requestHandlerMap} from '@molecule/api-resource-ai-conversation';
const [owner,outsider,project,legacy,malformed]=process.argv.slice(1);
const pool=createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
setProvider({name:'go-conversation-proof',async *chat(request){
  assert.equal(request.messages.length,2);
  assert.equal(request.messages[1].content,'go-shared-prompt');
  yield {type:'text',content:'go-shared-reply'};
  yield {type:'tool_use',id:'go-tool',name:'go_lookup',input:{query:'go-proof'}};
  yield {type:'done',usage:{inputTokens:5,outputTokens:2}};
}});
const app=express();
app.use(express.json(),(req,res,next)=>{
  if (req.headers['x-go-subject']) res.locals.session={userId:req.headers['x-go-subject']};
  next();
});
app.get('/projects/:projectId/chat',requestHandlerMap.history);
app.delete('/projects/:projectId/chat',requestHandlerMap.clear);
app.post('/projects/:projectId/chat',requestHandlerMap.chat);
const server=app.listen(0,'127.0.0.1');
await once(server,'listening');
const path='http://127.0.0.1:'+server.address().port+'/projects/'+project+'/chat';
const call=async (method,subject,status,query='')=>{
  const res=await fetch(path+query,{method,headers:subject?{'x-go-subject':subject}:{}});
  assert.equal(res.status,status);
  if (status!==204) return res.json();
};
try {
  const anonymous=await call('GET','',401);
  const denied=await call('GET',outsider,403);
  const legacyRow=await call('GET',owner,200);
  assert.deepEqual(legacyRow,{messages:[]});
  const invalid=[];
  for (const body of JSON.parse(malformed)) {
    const response=await fetch(path,{method:'POST',headers:{'content-type':'application/json','x-go-subject':owner},body});
    assert.equal(response.status,400);
    invalid.push(await response.json());
  }
  assert.deepEqual(await call('GET',owner,200),legacyRow);
  await call('DELETE',outsider,403,'?conversationId='+legacy);
  await call('DELETE',owner,204,'?conversationId='+legacy);
  const messages=[{role:'user',content:'go-published-history',timestamp:'2026-12-11T08:00:00.000Z'}];
  await pool.query('INSERT INTO conversations (id,"projectId",messages,"aiContext") VALUES ($1,$2,$3,$4)',
    [legacy,project,JSON.stringify(messages),'{}']);
  const complete=await call('GET',owner,200);
  assert.deepEqual(complete,{messages});
  const response=await fetch(path,{method:'POST',headers:{'content-type':'application/json','x-go-subject':owner},
    body:JSON.stringify({message:'go-shared-prompt',model:null})});
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type'),/^text\/event-stream/);
  const events=(await response.text()).split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)));
  // Include the provider's metered terminal event, excluding the extra marker sent by the published router.
  const stream=events.filter(event=>event.type!=='done'||event.usage);
  assert.deepEqual(stream.map(event=>event.type),['conversation','text','tool_use','done']);
  const after=await call('GET',owner,200);
  assert.deepEqual(after.messages.map(message=>message.content),['go-published-history','go-shared-prompt','go-shared-reply']);
  process.stdout.write(JSON.stringify({anonymous,denied,complete,after,stream,invalid}));
} finally {
  await new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
  await pool.end();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, owner, outsider, project, legacy, string(malformedJSON))
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	var reference struct {
		Anonymous, Denied struct{ ErrorKey string }
		Complete, After   struct{ Messages []aiconversation.Message }
		Stream            []aiconversation.Event
		Invalid           []httpmiddleware.ErrorBody
	}
	if err != nil || json.Unmarshal(output, &reference) != nil || len(reference.Complete.Messages) != 1 || len(reference.Invalid) != len(malformed) {
		t.Fatal("the published conversation resource did not complete its shared PostgreSQL checks")
	}
	for _, probe := range []struct {
		token string
		code  int
		key   string
	}{{"", 401, reference.Anonymous.ErrorKey}, {outsiderToken, 403, reference.Denied.ErrorKey}} {
		var response struct{ ErrorKey string }
		if json.Unmarshal(f.call(probe.code, "GET", path, probe.token, "").Body.Bytes(), &response) != nil ||
			probe.key == "" || response.ErrorKey != probe.key {
			t.Fatal("Go and the published TypeScript resource returned different conversation access errors")
		}
	}
	for index, body := range malformed {
		var response httpmiddleware.ErrorBody
		if json.Unmarshal(f.call(400, "POST", path, ownerToken, body).Body.Bytes(), &response) != nil || response != reference.Invalid[index] {
			t.Fatalf("Go returned a different published validation error for malformed chat request %d", index+1)
		}
	}
	if messages := conversationMessages(f, path, ownerToken); !reflect.DeepEqual(messages, reference.After.Messages) {
		t.Fatal("Go did not return the streamed history written by the published TypeScript resource")
	}
	f.call(204, "DELETE", path+"?conversationId="+legacy, ownerToken, "")
	if messages := conversationMessages(f, path, ownerToken); len(messages) != 0 {
		t.Fatal("Go did not clear the conversation written by the published TypeScript resource")
	}
	baseline, err := json.Marshal(reference.Complete.Messages)
	if err != nil {
		t.Fatal("could not prepare the common stream input")
	}
	if _, err := store.Create(t.Context(), "conversations", database.Record{"id": legacy, "projectId": project,
		"messages": string(baseline), "aiContext": `{}`}); err != nil {
		t.Fatal("could not restore the common stream input")
	}
	reply := f.call(200, "POST", path, ownerToken, `{"message":"go-shared-prompt","model":null}`)
	var events []aiconversation.Event
	for line := range strings.SplitSeq(reply.Body.String(), "\n") {
		if payload, ok := strings.CutPrefix(line, "data: "); ok {
			var event aiconversation.Event
			if json.Unmarshal([]byte(payload), &event) != nil {
				t.Fatal("Go sent an invalid conversation event")
			}
			events = append(events, event)
		}
	}
	if !reply.Flushed || reply.Header().Get("Content-Type") != "text/event-stream" || !reflect.DeepEqual(events, reference.Stream) {
		t.Fatal("Go and the published TypeScript resource returned different metered conversation events")
	}
}
