package app

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/activityfeed"
)

func TestPublishedTypeScriptActivityFeedSharesPostgreSQL(t *testing.T) {
	path := os.Getenv("MOLECULE_TEST_ACTIVITY_FEED_NODE_DIR")
	if path == "" {
		t.Skip("requires the pinned published TypeScript activity feed")
	}
	for _, schema := range []string{"LegacyGoSchema", "PublishedSchema"} {
		t.Run(schema, func(t *testing.T) {
			dsn := dbtest.PostgreSQLURL(t)
			pool, err := postgresql.Open(t.Context(), dsn)
			if err != nil {
				t.Fatal("could not open the isolated activity-feed database")
			}
			t.Cleanup(func() { _ = pool.Close() })
			if schema == "LegacyGoSchema" {
				removeDefaults := strings.NewReplacer(" DEFAULT gen_random_uuid()", "", " DEFAULT CURRENT_TIMESTAMP", "")
				for _, table := range activityFeedSchema(pool)[:2] {
					if _, err := pool.Exec(t.Context(), removeDefaults.Replace(table)); err != nil {
						t.Fatal("could not initialize the legacy activity table")
					}
				}
			} else {
				setup, err := os.ReadFile(filepath.Join(path, "node_modules", "@molecule", "api-resource-activity-feed", "src", "__setup__", "activity-feeds.sql"))
				if err != nil {
					t.Fatal("the published activity schema is missing")
				}
				if _, err := pool.Exec(t.Context(), string(setup)); err != nil {
					t.Fatal("could not initialize the published activity schema")
				}
			}
			exercisePublishedActivityFeed(t, pool, dsn, path)
		})
	}
}

func exercisePublishedActivityFeed(t *testing.T, pool database.Pool, dsn, reference string) {
	t.Helper()
	const root = "/api/activities"
	const timelinePath = root + "/go-article/go-doc%2Fgo-release"
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceActivityFeed}})
	authorToken, author := fixture.signup("go-activity-reference-author")
	viewerToken, viewer := fixture.signup("go-activity-reference-viewer")
	created := fixture.call(201, "POST", root, authorToken,
		fmt.Sprintf(`{"actorId":%q,"action":"go-created","resourceType":"go-article","resourceId":"go-doc/go-release","metadata":{"marker":"go-native"}}`, viewer))
	var entry activityfeed.Activity
	if err := json.Unmarshal(created.Body.Bytes(), &entry); err != nil || entry.ID == "" || entry.ActorID != author {
		t.Fatal("Go did not write the expected authenticated activity")
	}
	validation := `{"action":[],"resourceType":"go-article","resourceId":"go-doc"}`
	var badInput struct{ Error, ErrorKey string }
	if json.Unmarshal(fixture.call(400, "POST", root, authorToken, validation).Body.Bytes(), &badInput) != nil {
		t.Fatal("Go did not return a JSON validation result")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedActivityProgram, author, viewer, entry.ID, entry.CreatedAt, validation)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	if err != nil {
		t.Fatalf("published activity routes did not pass the shared database contract: %v", err)
	}
	var result struct {
		Created activityfeed.Activity
		LargeID string
		Invalid struct{ Error, ErrorKey string }
	}
	if json.Unmarshal(output, &result) != nil || result.Created.ID == "" || result.Created.ActorID != viewer || result.LargeID == "" ||
		badInput != result.Invalid {
		t.Fatal("the published activity result disagreed with Go identity or validation")
	}
	var timeline activityfeed.Page
	if json.Unmarshal(fixture.call(200, "GET", timelinePath+"?limit=2rows&offset=-1row", viewerToken, "").Body.Bytes(), &timeline) != nil ||
		timeline.Limit != 2 || timeline.Offset != -1 || timeline.Total != 2 || len(timeline.Data) != 2 || timeline.Data[0].ID != result.Created.ID ||
		timeline.Data[0].CreatedAt != result.Created.CreatedAt || timeline.Data[0].Metadata["marker"] != "go-published" || timeline.Data[1].ID != entry.ID {
		t.Fatal("Go lost the published timeline order, timestamps, or activity metadata")
	}
	if got := fixture.call(200, "GET", root+"/unseen", viewerToken, "").Body.String(); got != `{"count":2}` {
		t.Fatal("Go did not load the viewer's read position saved by the published handler")
	}
	fixture.call(204, "POST", root+"/seen", viewerToken, fmt.Sprintf(`{"upToId":%q}`, result.Created.ID))
	if got := fixture.call(200, "GET", root+"/unseen", viewerToken, "").Body.String(); got != `{"count":1}` {
		t.Fatal("Go did not advance the viewer's read position to the published activity")
	}
	fixture.call(204, "POST", root+"/seen", viewerToken, fmt.Sprintf(`{"upToId":%q}`, entry.ID))
	if got := fixture.call(200, "GET", root+"/unseen", viewerToken, "").Body.String(); got != `{"count":2}` {
		t.Fatal("Go did not honor the earlier read position accepted by the published handler")
	}
	if got := fixture.call(500, "POST", root+"/seen", viewerToken, `{"upToId":"go-opaque-cursor"}`).Body.String(); !strings.Contains(got, `"errorKey":"activityFeed.error.markSeenFailed"`) {
		t.Fatal("Go did not report the same PostgreSQL cursor write error as the published handler")
	}
	if got := fixture.call(200, "GET", root+"/unseen", authorToken, "").Body.String(); got != `{"count":3}` {
		t.Fatal("advancing one viewer modified another viewer's read position")
	}
	const noteSize = 70 << 10
	note := strings.Repeat("a", noteSize)
	fixture.call(201, "POST", root, authorToken, fmt.Sprintf(`{"action":"go-large-native","resourceType":"go-long-note","resourceId":"go-large","metadata":{"note":%q}}`, note))
	var notes activityfeed.Page
	if json.Unmarshal(fixture.call(200, "GET", root+"/go-long-note/go-large", viewerToken, "").Body.Bytes(), &notes) != nil ||
		notes.Total != 2 || len(notes.Data) != 2 || notes.Data[0].Metadata["note"] != note || notes.Data[1].ID != result.LargeID ||
		notes.Data[1].Metadata["note"] != note {
		t.Fatal("the live database did not preserve large metadata from both routes")
	}
}

const publishedActivityProgram = `
import assert from 'node:assert/strict'
import { once } from 'node:events'
import express from 'express'
import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-postgresql'
import { requestHandlerMap, routes } from '@molecule/api-resource-activity-feed'

const [author, viewer, first, timestamp, validation] = process.argv.slice(1)
const pool = createPool({ connectionString: process.env.GO_REFERENCE_DATABASE_URL })
setPool(pool)
setStore(createStore(pool))
const app = express()
app.use(express.json(), (req, res, next) => {
  if (req.get('X-Go-Fixture-Actor') !== 'anonymous') res.locals.session = {userId:viewer}
  next()
})
for (const route of routes) app[route.method]('/api' + route.path, requestHandlerMap[route.handler])
const server = app.listen(0, '127.0.0.1')
try {
  await once(server, 'listening')
  const call = async (status, method, path, body, actor = 'viewer') => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/activities' + path, {
      method, body, headers: {'Content-Type':'application/json','X-Go-Fixture-Actor':actor},
    })
    assert.equal(response.status,status,method + ' activity fixture')
    return status === 204 ? undefined : response.json()
  }
  const timelinePath = '/go-article/' + encodeURIComponent('go-doc/go-release')
  assert.equal((await call(401,'GET',timelinePath,undefined,'anonymous')).errorKey,'auth.unauthorized')
  const timeline = await call(200,'GET',timelinePath+'?limit=1row&offset=-1row')
  assert.deepEqual(timeline,{data:[{id:first,actorId:author,action:'go-created',resourceType:'go-article',resourceId:'go-doc/go-release',
    metadata:{marker:'go-native'},createdAt:timestamp}],total:1,limit:1,offset:-1})
  assert.deepEqual(await call(200,'GET','/unseen'),{count:1})
  await call(204,'POST','/seen',JSON.stringify({upToId:first,userId:author}))
  assert.deepEqual(await call(200,'GET','/unseen'),{count:0})
  const invalid = await call(400,'POST','',validation)
  const created = await call(201,'POST','',JSON.stringify({actorId:author,action:'go-edited',resourceType:'go-article',resourceId:'go-doc/go-release',metadata:{marker:'go-published'}}))
  assert.equal(created.actorId,viewer)
  assert.deepEqual(await call(200,'GET','/unseen'),{count:1})
  // The published driver converts timestamps to JavaScript Date values. Use
  // an exact millisecond cursor when comparing the public read semantics.
  await pool.query('UPDATE "activities" SET "createdAt" = date_trunc(\'milliseconds\', "createdAt") WHERE "id" = $1', [created.id])
  await call(204,'POST','/seen',JSON.stringify({upToId:created.id}))
  assert.deepEqual(await call(200,'GET','/unseen'),{count:0})
  await call(204,'POST','/seen',JSON.stringify({upToId:first}))
  assert.deepEqual(await call(200,'GET','/unseen'),{count:1})
  const opaqueCursor = await call(500,'POST','/seen',JSON.stringify({upToId:'go-opaque-cursor'}))
  assert.equal(opaqueCursor.errorKey,'activityFeed.error.markSeenFailed')
  assert.deepEqual(await call(200,'GET','/unseen'),{count:1})
  assert.deepEqual(await call(200,'GET','/feed?action=go-edited'),{data:[created],total:1,limit:20,offset:0})
  const large = await call(201,'POST','',JSON.stringify({action:'go-large-published',resourceType:'go-long-note',
    resourceId:'go-large',metadata:{note:'a'.repeat(70*1024)}}))
  for(let i=0;i<61;i++) await call(201,'POST','',JSON.stringify({action:'go-burst',resourceType:'go-feed-burst',resourceId:'go-event-'+i}))
  assert.equal((await call(200,'GET','/feed?resourceType=go-feed-burst')).total,61)
  await pool.query('DELETE FROM "activities" WHERE "resourceType" = $1 AND "actorId" = $2',['go-feed-burst',viewer])
  process.stdout.write(JSON.stringify({created,invalid,largeID:large.id}))
} finally {
  server.closeAllConnections()
  await new Promise((resolve,reject) => server.close(error => error ? reject(error) : resolve()))
  await pool.end()
}`
