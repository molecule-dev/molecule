package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/tag"
)

func TestSQLiteTagsHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-tags.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	tagsHTTP(t, pool)
}

func TestPostgreSQLTagsHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture could not open")
	}
	tagsHTTP(t, pool)
}

func tagsHTTP(t *testing.T, pool database.Pool) {
	t.Helper()
	t.Cleanup(func() { _ = pool.Close() })
	passwords, err := bcrypt.New(4)
	if err != nil {
		t.Fatal(err)
	}
	projectID := uuid.New()
	var ownerID string
	access := custom.New(custom.Config{})
	owners := map[string]tag.OwnerResolver{
		"projects": func(_ context.Context, request tag.OwnerContext) (bool, error) {
			return request.UserID == ownerID && request.ResourceID == projectID && request.ResourceType == "projects", nil
		},
	}
	runtime, err := New(t.Context(), Config{Database: pool, JWTSecret: strings.Repeat("a", 40), Passwords: passwords, Permissions: access,
		Resources: []Resource{ResourceUser, ResourceFollow, ResourceTag}, TagOwners: owners})
	if err != nil {
		t.Fatal(err)
	}
	defer runtime.Close()
	call := func(status int, method, path, token, body string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		recorder := httptest.NewRecorder()
		runtime.ServeHTTP(recorder, req)
		if recorder.Code != status {
			t.Fatalf("%s %s returned %d, want %d", method, path, recorder.Code, status)
		}
		return recorder
	}
	signup := func(name string) (string, string) {
		t.Helper()
		result := call(201, "POST", "/api/users", "", fmt.Sprintf(`{"username":%q,"password":"go-fixture-passphrase"}`, name))
		var user struct {
			AccessToken string
			Props       struct{ ID string }
		}
		if err := json.Unmarshal(result.Body.Bytes(), &user); err != nil || user.AccessToken == "" || !isID(user.Props.ID) {
			t.Fatal("test account did not authenticate")
		}
		return user.AccessToken, user.Props.ID
	}
	readTag := func(result *httptest.ResponseRecorder) tag.Tag {
		t.Helper()
		var item tag.Tag
		if err := json.Unmarshal(result.Body.Bytes(), &item); err != nil || !isID(item.ID) || item.Slug == "" {
			t.Fatal("tag did not return its wire fields")
		}
		return item
	}
	const tagPath = "/api/tags"
	admin, adminID := signup("go-tag-admin")
	owner, id := signup("go-tag-owner")
	ownerID = id
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-tag-management",
		Permissions: []permissions.Permission{{Action: "manage", Resource: "tag"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+adminID, role.Name, "") != nil {
		t.Fatal("test administrator could not receive the tag policy")
	}
	if result := call(200, "GET", tagPath+"/", "", ""); result.Body.String() != "[]" {
		t.Fatal("public taxonomy list did not have its empty array shape")
	}
	call(401, "POST", tagPath, "", `{"name":"Go tag"}`)
	if result := call(403, "POST", tagPath, owner, `{"name":"Go tag"}`); !strings.Contains(result.Body.String(), "tag.error.forbidden") {
		t.Fatal("parent owner gained taxonomy administration")
	}
	call(400, "POST", tagPath, admin, `{"name":"😀"}`)
	first := readTag(call(201, "POST", tagPath, admin, `{"name":" Go category ","color":"#12ab34","description":"go-fixture","slug":"go-forged"}`))
	second := readTag(call(201, "POST", tagPath, admin, `{"name":"Go category"}`))
	if first.Name != "Go category" || first.Slug != "go-category" || second.Slug != "go-category-2" || first.Color == nil ||
		*first.Color != "#12ab34" || first.ID == second.ID || first.CreatedAt == "" {
		t.Fatal("tag allocation did not create unique slugs or preserve public fields")
	}
	call(403, "PATCH", tagPath+"/"+first.ID, owner, `{"name":"Go outsider"}`)
	update := readTag(call(200, "PATCH", tagPath+"/"+first.ID, admin, `{"name":"Go updated","color":null}`))
	if update.Color != nil || update.Name != "Go updated" || update.Slug != first.Slug || update.ID != first.ID {
		t.Fatal("tag update changed its identity or did not clear the optional color")
	}
	call(200, "GET", tagPath+"/"+first.ID, "", "")
	path := "/api/projects/" + projectID + "/tags"
	attach := fmt.Sprintf(`{"tagId":%q}`, first.ID)
	call(401, "POST", path, "", attach)
	call(404, "POST", path, admin, attach)
	call(404, "POST", "/api/go-unknown/"+projectID+"/tags", owner, attach)
	call(400, "POST", path, owner, `{}`)
	service, err := bond.RequireSingleton[*tag.Service](runtime.Registry(), tag.Category)
	if err != nil {
		t.Fatal("the project's tag service was not bound")
	}
	ownerContext := tag.OwnerContext{UserID: ownerID, ResourceType: "projects", ResourceID: projectID}
	editor, err := service.ResourceEditor(t.Context(), ownerContext)
	if err != nil || !service.RemoveOwnerResolver("projects") || service.RemoveOwnerResolver("projects") {
		t.Fatal("could not resolve and remove the parent ownership policy")
	}
	if _, _, err := editor.Attach(t.Context(), first.ID); !errors.Is(err, tag.ErrNotFound) {
		t.Fatal("a previously authorized editor retained access after policy removal")
	}
	call(404, "POST", path, owner, attach)
	if err := service.SetOwnerResolver("projects", func(context.Context, tag.OwnerContext) (bool, error) {
		panic("go-private-resolver-message")
	}); err != nil {
		t.Fatal("could not inject the failing policy fixture")
	}
	response := call(404, "POST", path, owner, attach)
	if !strings.Contains(response.Body.String(), "tag.error.notFound") || strings.Contains(response.Body.String(), "go-private-resolver-message") {
		t.Fatal("failing ownership resolver did not deny access with public error details")
	}
	service.ClearOwnerResolvers()
	if _, ok := service.GetOwnerResolver("projects"); ok {
		t.Fatal("reset retained a previously registered policy")
	}
	if err := service.SetOwnerResolver("projects", owners["projects"]); err != nil || !service.IsWriteAuthorized(t.Context(), ownerContext) {
		t.Fatal("restored ownership policy did not authorize its parent")
	}
	created := call(201, "POST", path, owner, attach)
	reused := call(200, "POST", path, owner, attach)
	if created.Body.String() != reused.Body.String() || !strings.Contains(created.Body.String(), projectID) {
		t.Fatal("attaching an existing association was not idempotent")
	}
	var popular []tag.Popular
	if err := json.Unmarshal(call(200, "GET", tagPath+"/popular?limit=0x1", "", "").Body.Bytes(), &popular); err != nil ||
		len(popular) != 1 || popular[0].ID != first.ID || popular[0].Count != 1 {
		t.Fatal("popular tags did not count the public association")
	}
	var references tag.Tagged
	if err := json.Unmarshal(call(200, "GET", tagPath+"/"+first.Slug+"/resources?resourceType=projects", "", "").Body.Bytes(), &references); err != nil ||
		references.Tag.ID != first.ID || len(references.Resources) != 1 || references.Resources[0].ID != projectID {
		t.Fatal("tag slug did not resolve its associated project")
	}
	call(404, "DELETE", path+"/"+first.ID, admin, "")
	call(204, "DELETE", path+"/"+first.ID, owner, "")
	if result := call(404, "DELETE", path+"/"+first.ID, owner, ""); !strings.Contains(result.Body.String(), "tag.error.associationNotFound") {
		t.Fatal("missing same-owner association returned the wrong error")
	}
	call(201, "POST", path, owner, attach)
	call(204, "DELETE", tagPath+"/"+first.ID, admin, "")
	call(404, "GET", tagPath+"/"+first.Slug+"/resources", "", "")
	storage := pool.(database.Stores).DataStore()
	if count, err := storage.Count(t.Context(), "resource_tags", nil); err != nil || count != 0 {
		t.Fatal("deleted tag left an orphaned association")
	}
}
