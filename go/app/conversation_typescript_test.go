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
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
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
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceProject, ResourceAIConversation}})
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
	const script = `
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {setPool,setStore} from '@molecule/api-database';
import {createPool,createStore} from '@molecule/api-database-postgresql';
import {requestHandlerMap} from '@molecule/api-resource-ai-conversation';
const [owner,outsider,project,legacy]=process.argv.slice(1);
const pool=createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
const app=express();
app.use((req,res,next)=>{
  if (req.headers['x-go-subject']) res.locals.session={userId:req.headers['x-go-subject']};
  next();
});
app.get('/projects/:projectId/chat',requestHandlerMap.history);
app.delete('/projects/:projectId/chat',requestHandlerMap.clear);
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
  await call('DELETE',outsider,403,'?conversationId='+legacy);
  await call('DELETE',owner,204,'?conversationId='+legacy);
  const messages=[{role:'user',content:'go-published-history',timestamp:'2026-12-11T08:00:00.000Z'}];
  await pool.query('INSERT INTO conversations (id,"projectId",messages,"aiContext") VALUES ($1,$2,$3,$4)',
    [legacy,project,JSON.stringify(messages),'{}']);
  const complete=await call('GET',owner,200);
  assert.deepEqual(complete,{messages});
  process.stdout.write(JSON.stringify({anonymous,denied,complete}));
} finally {
  await new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
  await pool.end();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, owner, outsider, project, legacy)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	var reference struct {
		Anonymous, Denied struct{ ErrorKey string }
		Complete          struct{ Messages []aiconversation.Message }
	}
	if err != nil || json.Unmarshal(output, &reference) != nil || len(reference.Complete.Messages) != 1 {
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
	if messages := conversationMessages(f, path, ownerToken); !reflect.DeepEqual(messages, reference.Complete.Messages) {
		t.Fatal("Go did not return the history written by the published TypeScript resource")
	}
	f.call(204, "DELETE", path+"?conversationId="+legacy, ownerToken, "")
	if messages := conversationMessages(f, path, ownerToken); len(messages) != 0 {
		t.Fatal("Go did not clear the conversation written by the published TypeScript resource")
	}
}
