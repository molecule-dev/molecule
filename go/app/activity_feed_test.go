package app

import (
	"encoding/json"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/activityfeed"
)

func TestSQLiteActivityFeedHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-activity-feed.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite activity fixture")
	}
	activityFeedHTTP(t, pool, 204)
}

func TestPostgreSQLActivityFeedHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL activity fixture")
	}
	activityFeedHTTP(t, pool, 500)
}

func activityFeedHTTP(t *testing.T, pool database.Pool, opaqueCursorStatus int) {
	const path = "/api/activities"
	cfg := Config{Database: pool, Resources: []Resource{ResourceUser, ResourceActivityFeed}, Clock: func() time.Time { return time.Date(2026, 12, 7, 5, 6, 50, 0, time.UTC) }}
	f := newResourceFixture(t, cfg)
	author, authorID := f.signup("go-activity-actor")
	viewer, viewerID := f.signup("go-activity-reader")
	f.call(401, "GET", path+"/feed", "", "")
	if denied := f.call(401, "GET", path+"/go-article/go-one", "", "").Body.String(); !strings.Contains(denied, `"errorKey":"auth.unauthorized"`) {
		t.Fatal("anonymous timeline access returned the wrong error key")
	}
	f.call(400, "POST", path, author, `{"action":"","resourceType":"go-article","resourceId":"go-one"}`)
	f.call(400, "POST", path, author, `{"action":"go-invalid","resourceType":"go-article","resourceId":"go-one","metadata":[]}`)
	for _, test := range []struct{ endpoint, body, reason string }{
		{path, `[]`, ": Invalid input: expected object, received array"},
		{path, `{"action":7,"resourceType":"","metadata":null,"actorId":"ignored"}`, "action: Invalid input: expected string, received number, resourceType: Too small: expected string to have >=1 characters, resourceId: Invalid input: expected string, received undefined, metadata: Invalid input: expected record, received null"},
		{path, `{"action":[],"resourceType":"go-article","resourceId":"go-one"}`, "action: Invalid input: expected string, received array, action: Too small: expected array to have >=1 items"},
		{path + "/seen", `{"upToId":null}`, "upToId: Invalid input: expected string, received null"},
		{path + "/seen", `{"upToId":[]}`, "upToId: Invalid input: expected string, received array, upToId: Too small: expected array to have >=1 items"},
		{path + "/seen", fmt.Sprintf(`{"upToId":%q}`, strings.Repeat("🧪", 256)), "upToId: Too big: expected string to have <=255 characters"},
	} {
		response := f.call(400, "POST", test.endpoint, author, test.body)
		var result struct{ Error, ErrorKey string }
		if json.Unmarshal(response.Body.Bytes(), &result) != nil || result.ErrorKey != "activityFeed.error.validationFailed" || result.Error != test.reason {
			t.Fatalf("validation differed from the reference for %s: %s", test.endpoint, response.Body.String())
		}
	}
	log := func(token, payload string) activityfeed.Activity {
		t.Helper()
		var entry activityfeed.Activity
		if json.Unmarshal(f.call(201, "POST", path, token, payload).Body.Bytes(), &entry) != nil || !isID(entry.ID) {
			t.Fatal("event did not return a canonical activity shape")
		}
		return entry
	}
	page := func(endpoint, actor string) activityfeed.Page {
		t.Helper()
		var result activityfeed.Page
		if json.Unmarshal(f.call(200, "GET", endpoint, actor, "").Body.Bytes(), &result) != nil || result.Data == nil {
			t.Fatal("activity feed did not return a canonical page")
		}
		return result
	}
	count := func(token string, want int) {
		t.Helper()
		var result struct{ Count int }
		if json.Unmarshal(f.call(200, "GET", path+"/unseen", token, "").Body.Bytes(), &result) != nil || result.Count != want {
			t.Fatalf("unseen count mismatch, wanted %d", want)
		}
	}
	mark := func(token, id string, status int) {
		t.Helper()
		f.call(status, "POST", path+"/seen", token, fmt.Sprintf(`{"upToId":%q,"userId":%q}`, id, authorID))
	}
	count(viewer, 0)
	first := log(author, fmt.Sprintf(`{"actorId":%q,"action":"go-created","resourceType":"go-article","resourceId":"go-one","metadata":{"kind":"go-test"}}`, viewerID))
	if first.ActorID != authorID || first.Metadata["kind"] != "go-test" || first.ResourceType != "go-article" {
		t.Fatal("event allowed caller spoofing or lost metadata")
	}
	second := log(viewer, `{"action":"go-edited","resourceType":"go-article","resourceId":"go-two"}`)
	if second.ActorID != viewerID || second.Metadata != nil || second.CreatedAt <= first.CreatedAt {
		t.Fatal("second event lost identity, null metadata encoding or ordering under a frozen clock")
	}
	if got := page(path+"/feed?resourceType=go-article&limit=1&offset=1", viewer); got.Total != 2 || got.Limit != 1 || got.Offset != 1 || len(got.Data) != 1 || got.Data[0].ID != first.ID {
		t.Fatal("paginated feed omitted matching events or chronological order")
	}
	if got := page(path+"/feed?limit="+url.QueryEscape("\ufeff1row")+"&offset=1result", viewer); got.Total != 2 || got.Limit != 1 || got.Offset != 1 || len(got.Data) != 1 || got.Data[0].ID != first.ID {
		t.Fatal("pagination did not recognize the TypeScript decimal prefix")
	}
	if got := page(path+"/feed?limit=1&offset=-1", viewer); got.Total != 2 || got.Offset != -1 || len(got.Data) != 1 || got.Data[0].ID != second.ID {
		t.Fatal("the activity page did not echo the offset while safely querying from the beginning")
	}
	if got := page(path+"/feed?action=go-edited", author); got.Total != 1 || got.Data[0].ID != second.ID {
		t.Fatal("action did not filter the activity feed")
	}
	if got := page(path+"/feed?resourceType=", author); got.Total != 0 || len(got.Data) != 0 {
		t.Fatal("an explicit empty resource-type filter was ignored")
	}
	if got := page(path+"/go-article/go-one", viewer); got.Total != 1 || got.Data[0].ID != first.ID {
		t.Fatal("timeline omitted the selected resource scope")
	}
	count(viewer, 2)
	mark(viewer, uuid.New(), 204)
	count(viewer, 2)
	mark(viewer, first.ID, 204)
	count(viewer, 1)
	count(author, 2)
	mark(viewer, second.ID, 204)
	count(viewer, 0)
	mark(viewer, first.ID, 204)
	count(viewer, 1)
	var wg sync.WaitGroup
	for _, id := range []string{second.ID, first.ID, second.ID} {
		wg.Go(func() { mark(viewer, id, 204) })
	}
	wg.Wait()
	mark(viewer, second.ID, 204)
	count(viewer, 0)
	count(author, 2)
	f = newResourceFixture(t, cfg)
	count(viewer, 0)
	third := log(author, `{"action":"go-created","resourceType":"go-article","resourceId":"go-three"}`)
	if third.CreatedAt <= second.CreatedAt {
		t.Fatal("event order changed after restart")
	}
	count(viewer, 1)
	largeAction := strings.Repeat("🧪", 255)
	fourth := log(author, fmt.Sprintf(`{"action":%q,"resourceType":"go-article","resourceId":"go-four"}`, largeAction))
	if fourth.Action != largeAction {
		t.Fatal("the decoded language-neutral action did not persist")
	}
	compact := strings.ReplaceAll(uuid.New(), "-", "")
	legacy, err := pool.Query(t.Context(), `INSERT INTO "activities" ("id", "actorId", "action", "resourceType", "resourceId", "createdAt")
		VALUES ($1, $2, 'go-legacy', 'go-article', 'go-legacy', $3) RETURNING "id"`, compact, authorID, cfg.Clock().Add(time.Hour))
	if err != nil || len(legacy.Values) != 1 {
		t.Fatal("could not seed a row in the TypeScript activity layout")
	}
	legacyID := resourcewire.ID(legacy.Values[0][0])
	if result := page(path+"/feed?action=go-legacy", viewer); result.Total != 1 || len(result.Data) != 1 || result.Data[0].ID != legacyID {
		t.Fatal("feed did not expose the legacy activity identifier")
	}
	opaque := f.call(opaqueCursorStatus, "POST", path+"/seen", viewer, `{"upToId":"go-opaque-cursor"}`)
	if opaqueCursorStatus == 500 && !strings.Contains(opaque.Body.String(), `"errorKey":"activityFeed.error.markSeenFailed"`) {
		t.Fatal("the PostgreSQL cursor error used the wrong public error key")
	}
	if opaqueCursorStatus == 204 {
		count(viewer, 5)
	}
	mark(viewer, legacyID, 204)
	count(viewer, 0)
	escaped := log(author, `{"action":"go-encoded","resourceType":"go-article","resourceId":"go-parent/go-child%2Fleaf"}`)
	encodedPath := path + "/go-article/" + url.PathEscape(escaped.ResourceID)
	if result := page(encodedPath, viewer); result.Total != 1 || len(result.Data) != 1 || result.Data[0].ID != escaped.ID {
		t.Fatal("the timeline did not decode exactly one layer of a resource reference")
	}
	wideID := log(author, fmt.Sprintf(`{"action":"go-wide","resourceType":"go-article","resourceId":%q}`, strings.Repeat("🧪", 255)))
	if result := page(path+"/go-article/"+url.PathEscape(wideID.ResourceID), viewer); result.Total != 1 || len(result.Data) != 1 || result.Data[0].ID != wideID.ID {
		t.Fatal("the timeline could not retrieve a resource reference accepted at creation")
	}
	for i := range 61 {
		log(author, fmt.Sprintf(`{"action":"go-burst","resourceType":"go-feed-burst","resourceId":"go-event-%d"}`, i))
	}
	if result := page(path+"/feed?resourceType=go-feed-burst", viewer); result.Total != 61 {
		t.Fatal("the activity handler did not persist every request in the fixture burst")
	}
}
