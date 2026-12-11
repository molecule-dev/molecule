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
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/forumthread"
)

func TestPublishedForumThreadsSharePostgreSQL(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_FORUM_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript forum and database providers")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the published forum provider")
	}
	for _, schema := range []string{"Go", "Published"} {
		t.Run(schema, func(t *testing.T) { verifyPublishedForum(t, fixture, schema == "Published") })
	}
}

func verifyPublishedForum(t *testing.T, fixture string, publishedSchema bool) {
	t.Helper()
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated forum database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if publishedSchema {
		origin := filepath.Join(fixture, "node_modules", "@molecule", "api-resource-forum-thread", "src", "__setup__", "forum_threads.sql")
		ddl, err := os.ReadFile(origin)
		if err != nil {
			t.Fatal("could not read the published forum schema")
		}
		if _, err := pool.Exec(t.Context(), string(ddl)); err != nil {
			t.Fatal("could not initialize the published forum schema")
		}
	}
	access := custom.New(custom.Config{})
	const route = "/api/forum/threads"
	app := newResourceFixture(t, Config{Database: pool, Permissions: access,
		Resources: []Resource{ResourceUser, ResourceThread, ResourceForumThread}})
	authorToken, author := app.signup("go-forum-native-author")
	readerToken, reader := app.signup("go-forum-reference-reader")
	moderatorToken, moderator := app.signup("go-forum-reference-moderator")
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-forum-shared-moderators",
		Permissions: []permissions.Permission{{Action: "moderate", Resource: "forum-thread"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+moderator, role.Name, "") != nil {
		t.Fatal("could not configure the Go forum moderator")
	}
	var thread forumthread.Thread
	created := app.call(201, "POST", route, authorToken, `{"title":"Go Shared Café","body":"go-native-body"}`)
	if err := json.Unmarshal(created.Body.Bytes(), &thread); err != nil || !isID(thread.ID) {
		t.Fatal("Go did not create a shared forum thread")
	}
	path := route + "/" + thread.ID
	var root forumthread.Reply
	reply := app.call(201, "POST", path+"/replies", readerToken, `{"body":"go-native-reply"}`)
	if err := json.Unmarshal(reply.Body.Bytes(), &root); err != nil || !isID(root.ID) {
		t.Fatal("Go did not create a shared forum reply")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedForumProgram, author, reader, moderator, thread.ID, root.ID)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	if err != nil {
		t.Fatal("the published forum provider could not exercise the shared database")
	}
	var result struct {
		Foreign forumthread.Thread
		Child   forumthread.Reply
		Errors  []map[string]any
	}
	if err := json.Unmarshal(output, &result); err != nil || !isID(result.Foreign.ID) || !isID(result.Child.ID) || len(result.Errors) != 3 {
		t.Fatal("the published forum provider returned an invalid result")
	}
	for index, response := range [][]byte{
		app.call(401, "POST", route, "", `{"title":"go-unauthorized","body":"go-body"}`).Body.Bytes(),
		app.call(404, "PUT", path, readerToken, `{"title":"go-unauthorized"}`).Body.Bytes(),
		app.call(400, "POST", route, authorToken, `{"title":"","body":false}`).Body.Bytes(),
	} {
		var actual map[string]any
		if err := json.Unmarshal(response, &actual); err != nil || !reflect.DeepEqual(actual, result.Errors[index]) {
			t.Fatalf("forum error response %d differed from the published HTTP contract", index+1)
		}
	}
	var changed forumthread.Thread
	if err := json.Unmarshal(app.call(200, "GET", path, "", "").Body.Bytes(), &changed); err != nil ||
		changed.VoteScore != -1 || !changed.Pinned || changed.ReplyCount != 2 || changed.ViewCount != 1 {
		t.Fatal("Go did not see the published moderation, vote, nesting and view changes")
	}
	var edited forumthread.Thread
	if err := json.Unmarshal(app.call(200, "PUT", path, authorToken, `{"title":"go-native-edit"}`).Body.Bytes(), &edited); err != nil ||
		edited.Title != "go-native-edit" || edited.UpdatedAt != changed.UpdatedAt {
		t.Fatal("the Go thread patch modified the published timestamp contract")
	}
	var children []forumthread.Reply
	if err := json.Unmarshal(app.call(200, "GET", path+"/replies", "", "").Body.Bytes(), &children); err != nil ||
		len(children) != 2 || children[1].ID != result.Child.ID || children[1].ParentID == nil || *children[1].ParentID != root.ID {
		t.Fatal("Go did not preserve the nested reply written by the published provider")
	}
	app.call(204, "DELETE", route+"/replies/"+result.Child.ID, moderatorToken, "")
	if err := json.Unmarshal(app.call(200, "GET", path+"/replies", "", "").Body.Bytes(), &children); err != nil ||
		len(children) != 2 || !children[1].Deleted || children[1].Body != "[deleted]" || children[1].UpdatedAt != result.Child.UpdatedAt {
		t.Fatal("the Go reply deletion did not preserve the published thread and timestamp contract")
	}
	app.call(204, "DELETE", route+"/"+result.Foreign.ID, authorToken, "")
	app.call(404, "GET", route+"/"+result.Foreign.ID, "", "")
}

const publishedForumProgram = `
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {setPool,setStore} from '@molecule/api-database';
import {createPool,createStore} from '@molecule/api-database-postgresql';
import {createForumThreadRouter} from '@molecule/api-resource-forum-thread';

const [author, reader, moderator, id, reply] = process.argv.slice(1);
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
const app = express();
app.use(express.json(), (req,res,next)=>{
  const userId = req.get('X-Go-Fixture-User');
  if (userId) res.locals.session={userId};
  next();
});
const route = '/api/forum/threads';
app.use(route,createForumThreadRouter({isModeratorFor:userId=>userId===moderator}));
const server = app.listen(0,'127.0.0.1');
try {
  await once(server,'listening');
  const base = 'http://127.0.0.1:'+server.address().port+route;
  const call = async(method,path,user,status,body)=>{
    const headers={'Content-Type':'application/json'};
    if (user) headers['X-Go-Fixture-User']=user;
    const response=await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
    assert.equal(response.status,status);
    return status===204?undefined:response.json();
  };
  const path = '/'+id;
  const native=await call('GET',path,null,200);
  assert.equal(native.author_id,author);
  assert.equal(native.slug,'go-shared-cafe');
  assert.equal(native.view_count,0);
  assert.equal(native.reply_count,1);
  const errors = [
    await call('POST','',null,401,{title:'go-unauthorized',body:'go-body'}),
    await call('PUT',path,reader,404,{title:'go-unauthorized'}),
    await call('POST','',author,400,{title:'',body:false}),
  ];
  const moderated=await call('PUT',path,moderator,200,{status:'locked',is_pinned:true});
  assert.equal(moderated.is_pinned,true);
  assert.equal(moderated.updated_at,native.updated_at);
  await call('POST',path+'/replies',reader,400,{body:'go-locked-reply'});
  await call('PUT',path,moderator,200,{status:'open'});
  const child=await call('POST',path+'/replies',author,201,{body:'go-reference-child',parent_reply_id:reply});
  assert.deepEqual(await call('POST',path+'/vote',reader,200,{value:1}),{score:1});
  assert.deepEqual(await call('POST',path+'/vote',reader,200,{value:-1}),{score:-1});
  const foreign=await call('POST','',author,201,{title:'go-reference-thread',body:'go-reference-body'});
  assert.equal((await call('GET','?sort=pinned',null,200)).data[0].id,id);
  process.stdout.write(JSON.stringify({foreign,child,errors}));
} finally {
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  await pool.end();
}
`
