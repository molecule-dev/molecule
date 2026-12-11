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
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/comment"
)

func TestPublishedTypeScriptCommentsSharePostgreSQL(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_COMMENT_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published TypeScript comment resource")
	}
	for _, schema := range []string{"LegacyGoSchema", "PublishedSchema"} {
		t.Run(schema, func(t *testing.T) {
			dsn := dbtest.PostgreSQLURL(t)
			pool, err := postgresql.Open(t.Context(), dsn)
			if err != nil {
				t.Fatal("could not open the isolated PostgreSQL comment database")
			}
			t.Cleanup(func() { _ = pool.Close() })
			if schema == "LegacyGoSchema" {
				old := strings.NewReplacer(" DEFAULT gen_random_uuid()", "", " DEFAULT CURRENT_TIMESTAMP", "").Replace(commentSchema(pool)[0])
				if _, err := pool.Exec(t.Context(), old); err != nil {
					t.Fatal("could not initialize a legacy Go comments table")
				}
			} else {
				for _, file := range []string{"comments.sql", "comment_numbers.sql"} {
					setup, err := os.ReadFile(filepath.Join(reference, "node_modules", "@molecule", "api-resource-comment", "src", "__setup__", file))
					if err != nil {
						t.Fatal("the published comment setup is missing")
					}
					if _, err := pool.Exec(t.Context(), string(setup)); err != nil {
						t.Fatal("the published comment setup did not initialize PostgreSQL")
					}
				}
			}
			checkPublishedComments(t, pool, dsn, reference)
		})
	}
}

func checkPublishedComments(t *testing.T, pool database.Pool, dsn, reference string) {
	t.Helper()
	var ownerID string
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceComment},
		ResourceAccess: map[string]resource.AccessPolicy{
			"go-commentable": func(_ context.Context, _ database.DataStore, req resource.AccessRequest) (bool, error) {
				return req.ResourceID == "go-public" || req.ResourceID == "go-private" && req.ViewerID == ownerID, nil
			},
		}})
	owner, id := fixture.signup("go-comment-reference-owner")
	ownerID = id
	_, outsider := fixture.signup("go-comment-reference-outsider")
	const root = "/api/go-commentable/go-public/comments"
	const entries = "/api/comments/"
	decode := func(raw []byte) map[string]any {
		t.Helper()
		var value map[string]any
		if json.Unmarshal(raw, &value) != nil {
			t.Fatal("the comment response was not a JSON object")
		}
		return value
	}
	created := decode(fixture.call(201, "POST", root, owner, `{"body":"  Go original comment  ","authorName":"go-spoofed"}`).Body.Bytes())
	private := decode(fixture.call(201, "POST", "/api/go-commentable/go-private/comments", owner, `{"body":"Go private comment"}`).Body.Bytes())
	original, originalOK := created["id"].(string)
	hidden, hiddenOK := private["id"].(string)
	if !originalOK || !hiddenOK || original == "" || hidden == "" {
		t.Fatal("the Go comment routes did not return their row identities")
	}
	baseline := decode(fixture.call(200, "GET", entries+original, "", "").Body.Bytes())
	validation := `{"body":" \uFEFF ","parentId":"go-invalid","authorName":null}`
	badInput := decode(fixture.call(400, "POST", root, owner, validation).Body.Bytes())
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedCommentProgram, ownerID, outsider, original, hidden, validation)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	if err != nil {
		t.Fatalf("published comment routes did not pass the shared HTTP and PostgreSQL contract: %v", err)
	}
	var result struct {
		Baseline, BadInput, Created map[string]any
		DeletedReply                string
	}
	if json.Unmarshal(output, &result) != nil || !reflect.DeepEqual(result.Baseline, baseline) || !reflect.DeepEqual(result.BadInput, badInput) {
		t.Fatal("Go and the published comment routes disagreed on the same row or validation response")
	}
	foreignID, ok := result.Created["id"].(string)
	if !ok || foreignID == "" || result.DeletedReply == "" {
		t.Fatal("the published comment routes did not create rows in the shared schema")
	}
	fixture.call(404, "GET", entries+original, "", "")
	fixture.call(404, "GET", entries+result.DeletedReply, "", "")
	persisted := decode(fixture.call(200, "GET", root+"?limit=999unused", "", "").Body.Bytes())
	if !reflect.DeepEqual(persisted, map[string]any{
		"data": []any{result.Created}, "total": float64(1), "limit": float64(500), "offset": float64(0),
	}) {
		t.Fatal("shared numbering, owner profile, page bounds, or deletion changed across runtimes")
	}
	fixture.call(204, "DELETE", entries+foreignID, owner, "")
	data := pool.(database.Stores).DataStore()
	if count, err := data.Count(t.Context(), "comment_numbers", nil); err != nil || count != 1 {
		t.Fatal("cross-runtime deletion left orphaned sequence mappings")
	}
}

func checkPublishedGuestCommentScaffold(t *testing.T, reference, dsn string, fixture resourceFixture, ids guestCommentIDs) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedGuestCommentProgram,
		guestCommentPath, ids.Guest, ids.Account, ids.FirstReply, ids.SecondReply)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	if err != nil {
		t.Fatalf("published scaffold did not pass guest posting and ordering against the shared PostgreSQL database: %v", err)
	}
	_, encoded, ok := strings.Cut(string(output), "\ngo-comment-scaffold-result ")
	var want struct {
		Detail map[string]any
		Number int64
	}
	var got map[string]any
	if !ok || json.Unmarshal([]byte(encoded), &want) != nil {
		t.Fatal("published scaffold did not report a guest comment")
	}
	id, ok := want.Detail["id"].(string)
	if !ok || id == "" || json.Unmarshal(fixture.call(200, "GET", "/api/comments/"+id, "", "").Body.Bytes(), &got) != nil {
		t.Fatal("Go could not read the guest comment written by the published scaffold")
	}
	if !reflect.DeepEqual(got, want.Detail) {
		t.Fatal("Go and the published scaffold returned different details for the same guest comment")
	}
	var page comment.Page
	if json.Unmarshal(fixture.call(200, "GET", guestCommentPath, "", "").Body.Bytes(), &page) != nil {
		t.Fatal("Go could not list guest comments after the published write")
	}
	for _, entry := range page.Data {
		if entry.ID == id && entry.Number != nil && *entry.Number == want.Number {
			return
		}
	}
	t.Fatal("the guest comment's stable number changed between runtimes")
}

const publishedGuestCommentProgram = `
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {stripTypeScriptTypes} from 'node:module'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import express from 'express'
import {setPool, setStore} from '@molecule/api-database'
import {createPool, createStore} from '@molecule/api-database-postgresql'
import {registerResourceAccessPolicy} from '@molecule/api-resource-comment'
import '@molecule/api-resource-user'

const [path, guest, account, firstReply, secondReply] = process.argv.slice(1)
const temporary = await mkdtemp(join(process.cwd(), 'go-comment-scaffold-'))
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL})
setPool(pool)
setStore(createStore(pool))
registerResourceAccessPolicy('go-guest-post', ({resourceId, action}) =>
  resourceId === 'go-public/go-note' && (action === 'read' || action === 'create'))
let server
try {
  const sourcePath = 'node_modules/@molecule/api-resource-comment/src/scaffold-router.ts'
  const source = await readFile(sourcePath, 'utf8')
  const guestSetting = 'const ALLOW_GUEST_COMMENTS = false'
  assert.ok(source.includes(guestSetting))
  const modulePath = join(temporary, 'router.mjs')
  await writeFile(modulePath, stripTypeScriptTypes(source.replace(guestSetting, 'const ALLOW_GUEST_COMMENTS = true')), {mode:0o600})
  const {default: router} = await import(pathToFileURL(modulePath))
  const app = express()
  app.use(express.json())
  app.use('/api', router)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const call = async (endpoint, status, body) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + endpoint, {
      method: body ? 'POST' : 'GET', headers: {'Content-Type':'application/json'}, body: body && JSON.stringify(body),
    })
    assert.equal(response.status,status)
    return response.json()
  }
  const ids = async endpoint => (await call(endpoint, 200)).data.map(item => item.id)
  assert.deepEqual(await ids(path+'?order=asc'),[guest,account])
  assert.deepEqual(await ids(path+'?order=desc'),[account,guest])
  assert.deepEqual(await ids(path+'?order=desc&limit=1&offset=1'),[guest])
  const replies = '/api/comments/'+guest+'/replies'
  assert.deepEqual(await ids(replies),[firstReply,secondReply])
  assert.deepEqual(await ids(replies+'?order=desc'),[secondReply,firstReply])
  const invalid = await call(path,400,{body:'Go nameless comment'})
  assert.deepEqual(invalid,{error:'authorName: Name is required',errorKey:'comment.error.validationFailed'})
  const created = await call(path,201,{body:'Go published guest comment',authorName:'Go published guest'})
  assert.equal(created.userId,null)
  assert.equal(created.authorName,'Go published guest')
  assert.equal(created.resourceId,'go-public/go-note')
  assert.ok(created.number > 0)
  const detail = await call('/api/comments/'+created.id,200)
  process.stdout.write('\ngo-comment-scaffold-result '+JSON.stringify({detail,number:created.number}))
} finally {
  if (server) {
    server.closeAllConnections()
    await new Promise((resolve,reject) => server.close(error=>error?reject(error):resolve()))
  }
  await pool.end()
  await rm(temporary,{recursive:true,force:true})
}`

const publishedCommentProgram = `
import assert from 'node:assert/strict'
import { once } from 'node:events'
import express from 'express'
import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-postgresql'
import { registerResourceAccessPolicy, requestHandlerMap, routes } from '@molecule/api-resource-comment'
import '@molecule/api-resource-user'

const [owner, outsider, original, hidden, validation] = process.argv.slice(1)
const pool = createPool({ connectionString: process.env.GO_REFERENCE_DATABASE_URL })
setPool(pool)
setStore(createStore(pool))
registerResourceAccessPolicy('go-commentable', ({resourceId, viewerId}) =>
  resourceId === 'go-public' || resourceId === 'go-private' && viewerId === owner)
const app = express()
app.use(express.json(), (req, res, next) => {
  const actor = req.get('X-Go-Fixture-Actor')
  if (actor === 'owner' || actor === 'outsider') res.locals.session = { userId: actor === 'owner' ? owner : outsider }
  next()
})
for (const route of routes) app[route.method]('/api' + route.path, requestHandlerMap[route.handler])
const server = app.listen(0, '127.0.0.1')
try {
  await once(server, 'listening')
  const call = async (status, method, path, body, actor = 'owner') => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api' + path, {
      method, body, headers: { 'Content-Type': 'application/json', 'X-Go-Fixture-Actor': actor },
    })
    assert.equal(response.status, status, method + ' fixture request')
    return status === 204 ? undefined : response.json()
  }
  const root = '/go-commentable/go-public/comments'
  const entry = '/comments/' + original
  const baseline = await call(200, 'GET', entry, undefined, 'anonymous')
  assert.equal(baseline.userId, owner)
  assert.equal(baseline.author.id, owner)
  assert.equal(baseline.authorName, null)
  assert.equal(baseline.body, 'Go original comment')
  const badInput = await call(400, 'POST', root, validation)
  await call(401, 'POST', root, JSON.stringify({body:'Go guest attempt'}), 'anonymous')
  await call(404, 'GET', '/comments/' + hidden, undefined, 'outsider')
  await call(404, 'PUT', entry, JSON.stringify({body:'Go outsider edit'}), 'outsider')
  const reply = await call(201, 'POST', root, JSON.stringify({body:'Go published reply', parentId:original}), 'outsider')
  assert.equal(reply.parentId, original)
  const edited = await call(200, 'PUT', '/comments/' + reply.id, JSON.stringify({body:'Go updated reply'}), 'outsider')
  assert.equal(edited.body, 'Go updated reply')
  assert.ok(edited.editedAt)
  const replies = await call(200, 'GET', entry + '/replies?limit=3')
  assert.equal(replies.data[0].number, reply.number)
  assert.equal(replies.data[0].body, edited.body)
  assert.deepEqual(await call(200, 'GET', root + '/count'), {count:2})
  const created = await call(201, 'POST', root, JSON.stringify({body:'Go published top-level'}))
  assert.equal(created.number, reply.number + 1)
  await call(204, 'DELETE', entry)
  assert.deepEqual(await call(200, 'GET', root + '?limit=999unused'), {data:[created],total:1,limit:500,offset:0})
  process.stdout.write(JSON.stringify({baseline,badInput,created,deletedReply:reply.id}))
} finally {
  server.closeAllConnections()
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  await pool.end()
}`
