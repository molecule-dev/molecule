package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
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
	resources := []Resource{ResourceUser, ResourceTag, ResourceVersionHistory}
	if runtime, err := New(t.Context(), Config{Database: pool, Resources: resources, VersionHistoryAdmin: true}); runtime != nil || err == nil {
		t.Fatal("version administration initialized without its permissions provider")
	}
	access := custom.New(custom.Config{})
	f := newResourceFixture(t, Config{Database: pool, VersionOwners: owners, Resources: resources, Permissions: access, VersionHistoryAdmin: true})
	owner, id := f.signup("go-history-owner")
	ownerID = id
	outsider, outsiderID := f.signup("go-history-outsider")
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
	var invalid httpmiddleware.ErrorBody
	if err := json.Unmarshal(f.call(400, "POST", collection, owner, `{"reason":1}`).Body.Bytes(), &invalid); err != nil ||
		invalid.Error != "snapshot: Invalid input, reason: Invalid input: expected string, received number" || invalid.ErrorKey != "versionHistory.error.validationFailed" {
		t.Fatal("create did not return both canonical validation errors in field order")
	}
	first := read(f.call(201, "POST", collection, owner, `{"snapshot":"null","userId":"go-forged","reason":null}`))
	if first.Number != 1 || string(first.Snapshot) != `"null"` || string(first.Changes) != "null" ||
		first.UserID == nil || *first.UserID != ownerID || first.Reason != nil || first.ResourceType != "go-projects" || first.ResourceID != "go-history" {
		t.Fatal("first version lost the string scalar, owner or nullable wire fields")
	}
	second := read(f.call(201, "POST", collection, owner, `{"snapshot":{"old":null,"nested":{"a":[2,true],"b":3}}}`))
	third := read(f.call(201, "POST", collection, owner, `{"snapshot":{"nested":{"b":3,"a":[2,true]},"new":null},"reason":"go-change"}`))
	f.call(404, "GET", direct+first.ID, outsider, "")
	f.call(404, "POST", direct+first.ID+"/restore", outsider, "")
	if err := json.Unmarshal(f.call(400, "POST", direct+first.ID+"/restore", owner, `{"reason":[],"snapshot":"ignored"}`).Body.Bytes(), &invalid); err != nil ||
		invalid.Error != "reason: Invalid input: expected string, received array" || invalid.ErrorKey != "versionHistory.error.validationFailed" {
		t.Fatal("restore did not report the canonical reason error")
	}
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
	if err := json.Unmarshal(f.call(200, "GET", collection+"?limit=999rows&offset=-2", owner, "").Body.Bytes(), &page); err != nil ||
		page.Limit != 500 || page.Offset != -2 || len(page.Data) != 4 || page.Data[0].ID != restore.ID {
		t.Fatal("version pagination did not preserve the canonical limit and offset envelope")
	}
	service, err := bond.RequireSingleton[*versionhistory.Service](f.runtime.Registry(), versionhistory.Category)
	if err != nil {
		t.Fatal("version service was not bound to the application's registry")
	}
	systemVersion, err := service.RecordSystemSnapshot(t.Context(), "go-projects", "go-history-system", json.RawMessage(`{"go-job":true}`), nil)
	if err != nil || systemVersion.UserID != nil || systemVersion.Number != 1 || string(systemVersion.Snapshot) != `{"go-job":true}` {
		t.Fatal("system snapshot did not preserve its null author and first version")
	}
	f.call(404, "GET", direct+systemVersion.ID, outsider, "")
	if found := read(f.call(200, "GET", direct+systemVersion.ID, owner, "")); found.UserID != nil {
		t.Fatal("reading a system snapshot assigned an author")
	}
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
	if latest, err := resource.Latest(t.Context()); err != nil || latest.Number != 4+writers {
		t.Fatal("latest did not return the most recent version on its parent")
	}
	if _, found := service.GetOwnerResolver("go-projects"); !found || !service.RemoveOwnerResolver("go-projects") || service.RemoveOwnerResolver("go-projects") {
		t.Fatal("the ownership registry did not report exact registration changes")
	}
	if _, err := resource.Append(t.Context(), json.RawMessage(`null`), nil); !errors.Is(err, versionhistory.ErrNotFound) {
		t.Fatal("a previously authorized resource could still write after the resolver was removed")
	}
	if err := service.SetOwnerResolver("go-projects", func(context.Context, versionhistory.OwnerContext) (bool, error) {
		panic("synthetic owner resolver failure")
	}); err != nil {
		t.Fatal("could not replace the version ownership resolver")
	}
	f.call(404, "GET", direct+first.ID, owner, "")
	service.ClearOwnerResolvers()
	if _, found := service.GetOwnerResolver("go-projects"); found || !errors.Is(service.SetOwnerResolver("go-projects", nil), versionhistory.ErrInvalidResolver) {
		t.Fatal("clear or malformed registration left an ownership policy installed")
	}
	if err := service.SetOwnerResolver("go-projects", owners["go-projects"]); err != nil {
		t.Fatal("could not restore the original owner resolver")
	}
	cleanup, err := service.ForResource(t.Context(), versionhistory.OwnerContext{UserID: ownerID, ResourceType: "go-projects", ResourceID: "go-history-other"})
	if err != nil {
		t.Fatal("could not open the isolated history cleanup fixture")
	}
	if removed, err := cleanup.Delete(t.Context()); err != nil || removed != 1 {
		t.Fatal("parent history cleanup did not remove exactly its own version")
	}
	if _, err := cleanup.Latest(t.Context()); !errors.Is(err, versionhistory.ErrNotFound) {
		t.Fatal("a version remained after parent history cleanup")
	}
	f.call(200, "GET", direct+first.ID, owner, "")
	other := read(f.call(201, "POST", parent+"-admin/versions", owner, `{"snapshot":{"go-admin":true}}`))
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-history-admin",
		Permissions: []permissions.Permission{{Action: versionhistory.PermissionAction, Resource: versionhistory.PermissionResource}}})
	if err != nil || access.Assign(t.Context(), "user:"+outsiderID, role.Name, "") != nil {
		t.Fatal("could not assign version history administration")
	}
	if _, err := service.ByID(t.Context(), outsiderID, first.ID); !errors.Is(err, versionhistory.ErrNotFound) {
		t.Fatal("owner-only service inherited the permission provider")
	}
	f.call(200, "GET", direct+first.ID, outsider, "")
	f.call(404, "GET", direct+first.ID+"/diff/"+other.ID, outsider, "")
	adminRestore := read(f.call(201, "POST", direct+other.ID+"/restore", outsider, `{"reason":"go-admin-restore"}`))
	if adminRestore.Number != 2 || adminRestore.UserID == nil || *adminRestore.UserID != outsiderID ||
		adminRestore.Reason == nil || *adminRestore.Reason != "go-admin-restore" || string(adminRestore.Snapshot) != string(other.Snapshot) {
		t.Fatal("admin restore did not append the original snapshot with the authenticated actor and explicit reason")
	}
	adminResource, err := service.ForActor(outsiderID, access).ForResource(t.Context(), "go-projects", "go-history-admin")
	if err != nil || access.Revoke(t.Context(), "user:"+outsiderID, role.Name, "") != nil {
		t.Fatal("could not bind and revoke admin access on the fixture parent")
	}
	if _, err := adminResource.Latest(t.Context()); !errors.Is(err, versionhistory.ErrNotFound) {
		t.Fatal("a previously authorized admin retained access after role revocation")
	}
	f.call(404, "GET", direct+other.ID, outsider, "")
}
