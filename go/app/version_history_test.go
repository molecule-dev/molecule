package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/versionhistory"
)

func TestSQLiteVersionHistoryHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-history.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	versionHistoryHTTP(t, pool)
}

func TestPostgreSQLVersionHistoryHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture could not open")
	}
	t.Cleanup(func() { _ = pool.Close() })
	// The production TypeScript schema uses JSONB. Keep its scalar wire
	// types when the Go runtime is attached to an existing PostgreSQL database.
	schema := strings.ReplaceAll(versionSchema[0], `"snapshot" TEXT`, `"snapshot" JSONB`)
	schema = strings.ReplaceAll(schema, `"changes" TEXT`, `"changes" JSONB`)
	if _, err := pool.Exec(t.Context(), schema); err != nil {
		t.Fatal("could not initialize the PostgreSQL JSONB fixture")
	}
	versionHistoryHTTP(t, pool)
}

type resourceFixture struct {
	t       *testing.T
	runtime *Application
}

func (f resourceFixture) call(status int, method, path, token, body string) *httptest.ResponseRecorder {
	f.t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	recorder := httptest.NewRecorder()
	f.runtime.ServeHTTP(recorder, req)
	if recorder.Code != status {
		f.t.Fatalf("%s %s returned %d, want %d", method, path, recorder.Code, status)
	}
	return recorder
}

func (f resourceFixture) signup(name string) (string, string) {
	f.t.Helper()
	r := f.call(201, "POST", "/api/users", "", fmt.Sprintf(`{"username":%q,"password":"go-fixture-passphrase"}`, name))
	var result struct {
		AccessToken string
		Props       struct{ ID string }
	}
	if err := json.Unmarshal(r.Body.Bytes(), &result); err != nil || result.AccessToken == "" || !isID(result.Props.ID) {
		f.t.Fatal("test account did not authenticate")
	}
	return result.AccessToken, result.Props.ID
}

func newResourceFixture(t *testing.T, cfg Config) resourceFixture {
	t.Helper()
	t.Cleanup(func() { _ = cfg.Database.Close() })
	passwords, err := bcrypt.New(4)
	if err != nil {
		t.Fatal(err)
	}
	cfg.JWTSecret, cfg.Passwords = strings.Repeat("a", 40), passwords
	runtime, err := New(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	return resourceFixture{t: t, runtime: runtime}
}

func versionHistoryHTTP(t *testing.T, pool database.Pool) {
	const parent = "/api/go-projects/go-history"
	const collection = parent + "/versions"
	const direct = "/api/versions/"
	var ownerID string
	owners := map[string]versionhistory.OwnerResolver{
		"go-projects": func(_ context.Context, request versionhistory.OwnerContext) (bool, error) {
			return request.UserID == ownerID && strings.HasPrefix(request.ResourceID, "go-history"), nil
		},
	}
	f := newResourceFixture(t, Config{Database: pool, VersionOwners: owners, Resources: []Resource{ResourceUser, ResourceTag, ResourceVersionHistory}})
	owner, id := f.signup("go-history-owner")
	ownerID = id
	outsider, _ := f.signup("go-history-outsider")
	read := func(response *httptest.ResponseRecorder) versionhistory.Version {
		t.Helper()
		var result versionhistory.Version
		if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || !isID(result.ID) || result.CreatedAt == "" {
			t.Fatal("version response did not contain its required fields")
		}
		return result
	}
	f.call(401, "GET", collection, "", "")
	f.call(404, "GET", collection, outsider, "")
	f.call(404, "POST", "/api/go-unregistered/go-history/versions", owner, `{"snapshot":null}`)
	f.call(400, "POST", collection, owner, `{}`)
	f.call(400, "POST", collection, owner, `{"snapshot":null,"reason":1}`)
	first := read(f.call(201, "POST", collection, owner, `{"snapshot":"null","userId":"go-forged","reason":null}`))
	if first.Number != 1 || string(first.Snapshot) != `"null"` || string(first.Changes) != "null" ||
		first.UserID == nil || *first.UserID != ownerID || first.Reason != nil || first.ResourceType != "go-projects" || first.ResourceID != "go-history" {
		t.Fatal("first version lost the string scalar, owner or nullable wire fields")
	}
	second := read(f.call(201, "POST", collection, owner, `{"snapshot":{"old":null,"nested":{"a":[2,true],"b":3}}}`))
	third := read(f.call(201, "POST", collection, owner, `{"snapshot":{"nested":{"b":3,"a":[2,true]},"new":null},"reason":"go-change"}`))
	f.call(404, "GET", direct+first.ID, outsider, "")
	f.call(404, "POST", direct+first.ID+"/restore", outsider, "")
	f.call(400, "GET", collection+"/go-invalid", owner, "")
	f.call(404, "GET", collection+"/100", owner, "")
	if a := read(f.call(200, "GET", collection+"/1", owner, "")); a.ID != first.ID || string(a.Snapshot) != `"null"` {
		t.Fatal("reading by number changed the version identity or scalar")
	}
	if a := read(f.call(200, "GET", direct+first.ID, owner, "")); string(a.Snapshot) != `"null"` {
		t.Fatal("reading by ID replaced a string with JSON null")
	}
	diffPath := direct + third.ID + "/diff/" + second.ID
	f.call(404, "GET", diffPath, outsider, "")
	var difference versionhistory.Comparison
	if err := json.Unmarshal(f.call(200, "GET", diffPath, owner, "").Body.Bytes(), &difference); err != nil ||
		difference.From.ID != second.ID || difference.To.ID != third.ID || len(difference.Changes) != 2 ||
		string(difference.Changes["old"].Before) != "null" || difference.Changes["old"].After != nil ||
		difference.Changes["new"].Before != nil || string(difference.Changes["new"].After) != "null" {
		t.Fatal("reverse diff did not preserve ordered versions, nested equality and absent versus null")
	}
	restore := read(f.call(201, "POST", direct+first.ID+"/restore", owner, ""))
	if restore.Number != 4 || restore.ID == first.ID || string(restore.Snapshot) != `"null"` || restore.Reason == nil ||
		*restore.Reason != "Restored from version 1" {
		t.Fatal("restore did not append the same snapshot with a new identity and reason")
	}
	foreign := read(f.call(201, "POST", "/api/go-projects/go-history-other/versions", owner, `{"snapshot":null}`))
	f.call(404, "GET", direct+foreign.ID+"/diff/"+first.ID, owner, "")
	var page versionhistory.Page
	if err := json.Unmarshal(f.call(200, "GET", collection+"?limit=2&offset=1", owner, "").Body.Bytes(), &page); err != nil ||
		page.Total != 4 || page.Limit != 2 || page.Offset != 1 || len(page.Data) != 2 || page.Data[0].ID != third.ID || page.Data[1].ID != second.ID {
		t.Fatal("version page did not preserve total, order and pagination")
	}
	if count := f.call(200, "GET", collection+"/count", owner, ""); count.Body.String() != `{"total":4}` {
		t.Fatal("version count mixed multiple parents")
	}
	store := pool.(database.Stores).DataStore()
	service := versionhistory.New(store, owners, nil)
	resource, err := service.ForResource(t.Context(), versionhistory.OwnerContext{UserID: ownerID, ResourceType: "go-projects", ResourceID: "go-history"})
	if err != nil {
		t.Fatal(err)
	}
	const writers = 8
	numbers := make(chan int64, writers)
	var wg sync.WaitGroup
	for i := range writers {
		wg.Go(func() {
			item, err := resource.Append(t.Context(), json.RawMessage(fmt.Sprintf(`{"parallel":%d}`, i)), nil)
			if err != nil {
				t.Errorf("concurrent append failed: %v", err)
				return
			}
			numbers <- item.Number
		})
	}
	wg.Wait()
	close(numbers)
	seen := map[int64]bool{}
	for number := range numbers {
		if number <= 4 || number > 4+writers || seen[number] {
			t.Fatal("version numbers were duplicated or moved outside the contiguous range")
		}
		seen[number] = true
	}
	if len(seen) != writers {
		t.Fatalf("received %d out of %d concurrent versions", len(seen), writers)
	}
}
