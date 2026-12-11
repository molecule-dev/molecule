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
	"github.com/molecule-dev/molecule/go/resources/meeting"
)

func TestPublishedMeetingHTTPSharedPostgreSQL(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_MEETING_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript meeting and database packages")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the TypeScript meeting fixture")
	}
	for _, origin := range []string{"typescript-schema", "go-schema"} {
		t.Run(origin, func(t *testing.T) { verifyPublishedMeetingHTTP(t, reference, origin == "typescript-schema") })
	}
}

func verifyPublishedMeetingHTTP(t *testing.T, reference string, publishedSchema bool) {
	t.Helper()
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated meeting database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if publishedSchema {
		schema, err := os.ReadFile(filepath.Join(reference, "node_modules", "@molecule", "api-resource-meeting", "src", "__setup__", "meetings.sql"))
		if err != nil {
			t.Fatal("could not read the published meeting schema")
		}
		if _, err := pool.Exec(t.Context(), string(schema)); err != nil {
			t.Fatal("could not initialize the published meeting schema")
		}
	}
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceMeeting}})
	owner, ownerID := f.signup("go-meeting-mixed-owner")
	other, otherID := f.signup("go-meeting-mixed-other")
	const route = "/api/meetings"
	start := "2026-12-08T10:00:00+02:00"
	if !publishedSchema {
		start = "2026-12-08T08:00"
	}
	payload := fmt.Sprintf(`{"title":"go-native-meeting","attendees":[{"name":"Go attendee","email":"go-attendee@example.test"}],"scheduled_at":%q}`, start)
	original := f.call(201, "POST", route, owner, payload)
	var created meeting.Meeting
	if json.Unmarshal(original.Body.Bytes(), &created) != nil || !isID(created.ID) {
		t.Fatal("Go could not write to the shared meeting schema")
	}
	path := route + "/" + created.ID
	var action meeting.ActionItem
	if json.Unmarshal(f.call(201, "POST", path+"/action-items", owner, `{"description":"go-native-action","due_date":"2026-12-12T01:00:00+02:00"}`).Body.Bytes(), &action) != nil || !isID(action.ID) {
		t.Fatal("Go could not write the first shared action item")
	}
	const script = `
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {setPool,setStore} from '@molecule/api-database';
import {createPool,createStore} from '@molecule/api-database-postgresql';
import {createMeetingRouter} from '@molecule/api-resource-meeting';
const [owner,other,id,action] = process.argv.slice(1);
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
const app = express();
app.use(express.json(), (req,res,next)=>{ if (req.headers['x-go-subject']) res.locals.session={userId:req.headers['x-go-subject']}; next(); });
app.use('/api/meetings', createMeetingRouter());
const server = app.listen(0,'127.0.0.1');
await once(server,'listening');
const base = 'http://127.0.0.1:'+server.address().port+'/api/meetings';
const call = async (method,path,subject,status,body)=>{
  const res = await fetch(base+path,{method,headers:{'content-type':'application/json',...(subject ? {'x-go-subject':subject} : {})},body:body===undefined?undefined:JSON.stringify(body)});
  assert.equal(res.status,status);
  return status===204?undefined:res.json();
};
try {
  const path = '/'+id;
  const goMeeting = await call('GET',path,owner,200);
  assert.equal(goMeeting.id,id);
  assert.equal(goMeeting.owner_id,owner);
  assert.equal(goMeeting.scheduled_at,'2026-12-08T08:00:00.000Z');
  assert.equal(goMeeting.attendees[0].email,'go-attendee@example.test');
  const unauthorized = await call('GET','',null,401);
  const hidden = await call('GET',path,other,404);
  const malformed = await call('POST','',owner,400,{title:'',attendees:[{name:'',email:'go-invalid'}]});
  const end = '2026-12-08T08:01:10.500Z';
  await call('PUT',path,owner,200,{started_at:'2026-12-08T08:00:00Z',ended_at:end,status:'completed'});
  const earlier = await call('PUT',path,owner,200,{ended_at:'2026-12-08T07:00:00Z'});
  const equal = await call('PUT',path,owner,200,{ended_at:'2026-12-08T08:00:00Z'});
  const cleared = await call('PUT',path,owner,200,{ended_at:null});
  assert.equal(earlier.duration_seconds,71);
  assert.equal(equal.duration_seconds,71);
  assert.equal(cleared.duration_seconds,71);
  assert.equal(cleared.ended_at,null);
  const changed = await call('PUT',path,owner,200,{ended_at:'2026-12-08T08:01:11Z'});
  assert.equal(changed.duration_seconds,71);
  await pool.query('UPDATE meetings SET duration_seconds=0 WHERE id=$1',[id]);
  const repaired = await call('PUT',path,owner,200,{status:'completed'});
  assert.equal(repaired.duration_seconds,71);
  const goAction = await call('PUT',path+'/action-items/'+action,owner,200,{is_completed:true});
  assert.equal(goAction.due_date,'2026-12-12');
  assert.equal(goAction.is_completed,true);
  const reference = await call('POST','',owner,201,{title:'go-reference-meeting'});
  assert.equal(reference.status,'completed');
  const referenceAction = await call('POST','/'+reference.id+'/action-items',owner,201,{description:'go-reference-action',due_date:'2026-12-15T23:00:00-05:00'});
  assert.equal(referenceAction.due_date,'2026-12-15');
  assert.equal((await call('GET','?status=completed',owner,200)).total,2);
  assert.deepEqual((await call('GET','?status=completed',other,200)).data,[]);
  const countOnly = await call('GET','?status=completed&page=2&limit=0',owner,200);
  assert.deepEqual(countOnly,{data:[],total:2});
  const firstPage = await call('GET','?status=completed&page=1&limit=1',owner,200);
  assert.equal(firstPage.data[0].id,reference.id);
  const secondPage = await call('GET','?status=completed&page=2&limit=1',owner,200);
  assert.equal(secondPage.data[0].id,id);
  const local = await call('POST','',owner,201,{title:'go-local-time',scheduled_at:'2026-12-08T08:00'});
  assert.equal(local.scheduled_at,goMeeting.scheduled_at);
  const durationFixture = await call('POST','',owner,201,{title:'go-duration-reference'});
  const durationPath='/'+durationFixture.id;
  const fractional = await call('PUT',durationPath,owner,200,{started_at:'2026-12-08T08:00:00.001900Z',ended_at:'2026-12-08T08:00:00.501100Z'});
  const clearedStart = await call('PUT',durationPath,owner,200,{started_at:null,ended_at:'2026-12-08T08:00:02Z'});
  assert.equal(clearedStart.started_at,null);
  const durations=[fractional.duration_seconds,clearedStart.duration_seconds];
  assert.deepEqual(durations,[1,2]);
  await call('DELETE',durationPath,owner,204);
  process.stdout.write(JSON.stringify({goMeeting,goAction,reference,referenceAction,local,earlier,equal,cleared,countOnly,repaired,firstPage,secondPage,durations,errors:[unauthorized,hidden,malformed]}));
} finally {
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  await pool.end();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, ownerID, otherID, created.ID, action.ID)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	var result struct {
		GoMeeting, GoAction, Reference, ReferenceAction, Local, Earlier, Equal, Cleared map[string]any
		CountOnly, Repaired, FirstPage, SecondPage                                      map[string]any
		Errors                                                                          []map[string]any
		Durations                                                                       []int64
	}
	if err != nil || json.Unmarshal(output, &result) != nil || len(result.Errors) != 3 {
		t.Fatal("the published meeting router did not finish the shared PostgreSQL fixture")
	}
	match := func(body []byte, want map[string]any, label string) {
		t.Helper()
		var got map[string]any
		if json.Unmarshal(body, &got) != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("%s differed between the Go and TypeScript HTTP responses", label)
		}
	}
	match(original.Body.Bytes(), result.GoMeeting, "Go-created meeting")
	localID, _ := result.Local["id"].(string)
	if !isID(localID) {
		t.Fatal("TypeScript did not create the local-time meeting")
	}
	match(f.call(200, "GET", route+"/"+localID, owner, "").Body.Bytes(), result.Local, "Meeting created with a local timestamp")
	match(f.call(200, "GET", path, owner, "").Body.Bytes(), result.Repaired, "TypeScript meeting update")
	match(f.call(200, "GET", route+"?status=completed&page=2&limit=0", owner, "").Body.Bytes(), result.CountOnly, "Count-only meeting page")
	match(f.call(200, "GET", route+"?status=completed&page=1&limit=1", owner, "").Body.Bytes(), result.FirstPage, "Unscheduled meeting page")
	match(f.call(200, "GET", route+"?status=completed&page=2&limit=1", owner, "").Body.Bytes(), result.SecondPage, "Scheduled meeting page")
	if _, err := pool.Exec(t.Context(), `UPDATE meetings SET duration_seconds=0 WHERE id=$1`, created.ID); err != nil {
		t.Fatal("could not set the stale duration on the shared meeting")
	}
	for _, transition := range []struct {
		body string
		want map[string]any
	}{
		{`{"status":"completed"}`, result.Repaired},
		{`{"ended_at":"2026-12-08T07:00:00Z"}`, result.Earlier},
		{`{"ended_at":"2026-12-08T08:00:00Z"}`, result.Equal},
		{`{"ended_at":null}`, result.Cleared},
	} {
		var actual map[string]any
		if json.Unmarshal(f.call(200, "PUT", path, owner, transition.body).Body.Bytes(), &actual) != nil {
			t.Fatal("Go did not return the changed meeting")
		}
		delete(actual, "updated_at")
		delete(transition.want, "updated_at")
		if !reflect.DeepEqual(actual, transition.want) {
			t.Fatal("Go and TypeScript changed different fields for the meeting timestamps")
		}
	}
	var durationFixture meeting.Meeting
	if json.Unmarshal(f.call(201, "POST", route, owner, `{"title":"go-native-duration"}`).Body.Bytes(), &durationFixture) != nil || !isID(durationFixture.ID) {
		t.Fatal("could not create the Go duration fixture")
	}
	durationPath := route + "/" + durationFixture.ID
	durations := []int64{}
	for _, body := range []string{
		`{"started_at":"2026-12-08T08:00:00.001900Z","ended_at":"2026-12-08T08:00:00.501100Z"}`,
		`{"started_at":null,"ended_at":"2026-12-08T08:00:02Z"}`,
	} {
		if json.Unmarshal(f.call(200, "PUT", durationPath, owner, body).Body.Bytes(), &durationFixture) != nil {
			t.Fatal("could not update the Go duration fixture")
		}
		durations = append(durations, durationFixture.DurationSeconds)
	}
	if !reflect.DeepEqual(durations, result.Durations) || durationFixture.StartedAt != nil {
		t.Fatal("Go and TypeScript measured different durations for the same timestamps")
	}
	f.call(204, "DELETE", durationPath, owner, "")
	var actions []map[string]any
	if json.Unmarshal(f.call(200, "GET", path+"/action-items", owner, "").Body.Bytes(), &actions) != nil || len(actions) != 1 || !reflect.DeepEqual(actions[0], result.GoAction) {
		t.Fatal("Go could not read the action update made by the TypeScript router")
	}
	for i, reply := range [][]byte{
		f.call(401, "GET", route, "", "").Body.Bytes(),
		f.call(404, "GET", path, other, "").Body.Bytes(),
		f.call(400, "POST", route, owner, `{"title":"","attendees":[{"name":"","email":"go-invalid"}]}`).Body.Bytes(),
	} {
		match(reply, result.Errors[i], "Meeting error")
	}
	referenceID, _ := result.Reference["id"].(string)
	if !isID(referenceID) {
		t.Fatal("TypeScript did not return a generated shared meeting ID")
	}
	referencePath := route + "/" + referenceID
	match(f.call(200, "GET", referencePath, owner, "").Body.Bytes(), result.Reference, "TypeScript-created meeting")
	if json.Unmarshal(f.call(200, "GET", referencePath+"/action-items", owner, "").Body.Bytes(), &actions) != nil || len(actions) != 1 || !reflect.DeepEqual(actions[0], result.ReferenceAction) {
		t.Fatal("Go could not read the action written by the TypeScript router")
	}
	f.call(204, "DELETE", referencePath, owner, "")
	rows, err := pool.Query(t.Context(), `SELECT id FROM meeting_action_items WHERE meeting_id=$1`, referenceID)
	if err != nil || len(rows.Values) != 0 {
		t.Fatal("Go deletion did not remove the TypeScript meeting's action item")
	}
}
