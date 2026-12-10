package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/template"
)

func TestSQLiteTemplateHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-templates.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite template database")
	}
	templateHTTP(t, pool)
}

func TestPostgreSQLTemplateHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL template database")
	}
	templateHTTP(t, pool)
}

func templateHTTP(t *testing.T, pool database.Pool) {
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceTemplate}})
	owner, ownerID := f.signup("go-template-owner")
	outsider, outsiderID := f.signup("go-template-outsider")
	const route = "/api/resource-templates"
	validationError := func(method, target, request, diagnostic string) {
		t.Helper()
		var body struct {
			Error    string `json:"error"`
			ErrorKey string `json:"errorKey"`
		}
		if err := json.Unmarshal(f.call(400, method, target, owner, request).Body.Bytes(), &body); err != nil ||
			body.ErrorKey != "template.error.validationFailed" || body.Error != diagnostic {
			t.Fatalf("template diagnostic = %q (%s), want %q", body.Error, body.ErrorKey, diagnostic)
		}
	}
	validationError("POST", route, `{"resourceType":"go-page","slug":"go-slug","name":"Go fixture"}`,
		"snapshot: Invalid input: expected nonoptional, received undefined")
	validationError("POST", route, `{"resourceType":[],"slug":"Go Wrong","name":"","description":3,"snapshot":{},"variables":[{"name":"a.b","defaultValue":{},"required":null,"description":false},null],"tags":["",null],"isPublic":1}`,
		"resourceType: Invalid input: expected string, received array, resourceType: Too small: expected array to have >=1 items, slug: Invalid string: must match pattern /^[a-z0-9][a-z0-9-_]*$/, name: Too small: expected string to have >=1 characters, description: Invalid input: expected string, received number, variables.0.name: Invalid string: must match pattern /^[a-zA-Z_][a-zA-Z0-9_]*$/, variables.0.defaultValue: Invalid input, variables.0.required: Invalid input: expected boolean, received null, variables.0.description: Invalid input: expected string, received boolean, variables.1: Invalid input: expected object, received null, tags.0: Too small: expected string to have >=1 characters, tags.1: Invalid input: expected string, received null, isPublic: Invalid input: expected boolean, received number")
	data := `{"resourceType":"go-project","slug":"go-project","name":"go-project","createdBy":"untrusted","snapshot":{"title":["{{ title }}","{{need}}","{{nullable}}","{{count}}","{{enabled}}"],"{{key}}":12},"variables":[{"name":"title","defaultValue":"go-default"},{"name":"nullable","defaultValue":null,"required":true},{"name":"unused","required":true}],"tags":["go-alpha"]}`
	f.call(401, "POST", route, "", data)
	var item template.Template
	if err := json.Unmarshal(f.call(201, "POST", route, owner, data).Body.Bytes(), &item); err != nil ||
		item.Version != 1 || item.CreatedBy == nil || *item.CreatedBy != ownerID || item.ID == "" || item.Public {
		t.Fatal("template creation did not preserve identity, ownership and defaults")
	}
	path := route + "/" + item.ID
	f.call(409, "POST", route, outsider, data)
	f.call(404, "GET", path, outsider, "")
	f.call(404, "POST", path+"/instantiate", outsider, `{}`)
	f.call(403, "PATCH", path, outsider, `{"isPublic":true}`)
	f.call(403, "DELETE", path, outsider, "")
	var applied struct {
		Payload struct {
			Title []string `json:"title"`
			Key   int      `json:"{{key}}"`
		} `json:"payload"`
		Variables template.Values `json:"resolvedVariables"`
		Missing   []string        `json:"missingVariables"`
	}
	request := `{"variables":{"count":-0,"enabled":false,"extra":"go-data"}}`
	if err := json.Unmarshal(f.call(200, "POST", path+"/instantiate", owner, request).Body.Bytes(), &applied); err != nil ||
		!slices.Equal(applied.Payload.Title, []string{"go-default", "{{need}}", "", "0", "false"}) || applied.Payload.Key != 12 ||
		!slices.Equal(applied.Missing, []string{"need", "nullable", "unused"}) || string(applied.Variables["extra"]) != `"go-data"` {
		t.Fatal("template substitutions or missing-variable order did not match the wire contract")
	}
	validationError("POST", path+"/instantiate", `{"variables":{"b":[],"10":[],"2":{},"a":{},"b":{}}}`,
		"variables.2: Invalid input, variables.10: Invalid input, variables.b: Invalid input, variables.a: Invalid input")
	validationError("POST", path+"/instantiate", `{"variables":null}`, "variables: Invalid input: expected record, received null")
	validationError("PATCH", path, `{"name":null,"snapshot":null,"tags":null,"variables":null,"isPublic":null}`,
		"name: Invalid input: expected string, received null, variables: Invalid input: expected array, received null, tags: Invalid input: expected array, received null, isPublic: Invalid input: expected boolean, received null")
	var after template.Template
	if json.Unmarshal(f.call(200, "PATCH", path, owner, `{"NAME":"Go uppercase","IsPublic":true}`).Body.Bytes(), &after) != nil || after.Version != 1 || after.Public {
		t.Fatal("an unknown field changed template state or version")
	}
	const storedTimestamp = "2000-01-01T00:00:00.000Z"
	if _, err := pool.Exec(t.Context(), `UPDATE "resource-templates" SET "updatedAt" = $1 WHERE "id" = $2`, storedTimestamp, item.ID); err != nil {
		t.Fatal("could not set the template fixture's original update timestamp")
	}
	var page template.Page
	filter := "?tags=go-other,go-alpha&createdBy=" + ownerID
	if json.Unmarshal(f.call(200, "GET", route+filter, outsider, "").Body.Bytes(), &page) != nil || page.Total != 0 {
		t.Fatal("a creator filter exposed someone else's private template")
	}
	if json.Unmarshal(f.call(200, "GET", route+filter+"&limit=999", owner, "").Body.Bytes(), &page) != nil || page.Total != 1 || page.Limit != 500 {
		t.Fatal("the template list failed to intersect tags, ownership and size bounds")
	}
	service, ok := bond.Get[*template.Service](f.runtime.Registry(), template.Category)
	if !ok {
		t.Fatal("template service was not registered")
	}
	if _, err := service.ReadBySlug(t.Context(), outsiderID, "go-project", "go-project"); !errors.Is(err, template.ErrNotFound) {
		t.Fatal("private template was exposed through slug lookup")
	}
	const competingCreates = 4
	creates := make(chan error, competingCreates)
	for range competingCreates {
		go func() {
			created, err := service.Create(t.Context(), ownerID, template.CreateInput{ResourceType: "go-transaction", Slug: "go-competing-create",
				Name: "Go concurrent fixture", Snapshot: json.RawMessage(`{"go":"created"}`)})
			if err == nil && (created.Version != 1 || created.CreatedBy == nil || *created.CreatedBy != ownerID) {
				t.Error("the winning transaction returned a different template state")
			}
			creates <- err
		}()
	}
	winners := 0
	for range competingCreates {
		switch err := <-creates; {
		case err == nil:
			winners++
		case errors.Is(err, template.ErrConflict):
		default:
			t.Fatal("a competing create failed without reporting a duplicate")
		}
	}
	if winners != 1 {
		t.Fatal("concurrent creates did not leave exactly one committed template")
	}
	const concurrentEdits = 6
	errQueue := make(chan error, concurrentEdits)
	for range concurrentEdits {
		go func() {
			_, err := service.Update(t.Context(), ownerID, item.ID, template.UpdateInput{
				Name: resourcewire.Optional[string]{Set: true, Value: "go-concurrent"},
			})
			errQueue <- err
		}()
	}
	for range concurrentEdits {
		if err := <-errQueue; err != nil {
			t.Fatalf("concurrent template version update failed: %v", err)
		}
	}
	if json.Unmarshal(f.call(200, "PATCH", path, owner, `{"snapshot":"go-scalar {{title}}","description":null,"isPublic":true}`).Body.Bytes(), &after) != nil ||
		after.Version != 2+concurrentEdits || after.UpdatedAt != storedTimestamp || string(after.Snapshot) != `"go-scalar {{title}}"` {
		t.Fatal("template edits lost version increments, the stored timestamp or the scalar snapshot")
	}
	if found, err := service.ReadBySlug(t.Context(), "", "go-project", "go-project"); err != nil || found.ID != item.ID {
		t.Fatal("a public template could not be read by slug")
	}
	if json.Unmarshal(f.call(200, "GET", route+filter+"&publicOnly=1", outsider, "").Body.Bytes(), &page) != nil || page.Total != 1 || page.Data[0].ID != item.ID {
		t.Fatal("public templates were not visible to another authenticated user")
	}
	f.call(200, "POST", path+"/instantiate", outsider, "")
	if json.Unmarshal(f.call(200, "PATCH", path, owner, `{"snapshot":null}`).Body.Bytes(), &after) != nil || string(after.Snapshot) != `null` {
		t.Fatal("an explicit JSON null snapshot was not preserved")
	}
	f.call(204, "DELETE", path, owner, "")
	f.call(404, "GET", path, owner, "")
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	if err := store.WithinTransaction(t.Context(), func(ctx context.Context, tx database.DataStore) error {
		start := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
		for _, tie := range []struct {
			id, slug string
			public   bool
		}{
			{"10000000-0000-4000-8000-000000000001", "go-owned-tie", false},
			{"f0000000-0000-4000-8000-000000000001", "go-public-tie", true},
		} {
			if _, err := tx.Create(ctx, "resource-templates", database.Record{"id": tie.id, "resourceType": "go-page-ties", "slug": tie.slug,
				"name": tie.slug, "snapshot": "{}", "createdBy": ownerID, "isPublic": tie.public, "createdAt": start, "updatedAt": start}); err != nil {
				return err
			}
		}
		for i := range 205 {
			name := fmt.Sprintf("go-template-page-%03d", i)
			stamp := start.Add(time.Duration(i) * time.Second)
			_, err := tx.Create(ctx, "resource-templates", database.Record{"id": uuid.New(), "resourceType": "go-pagination", "slug": name,
				"name": name, "snapshot": "{}", "tags": `["go-page"]`, "createdBy": ownerID, "isPublic": true, "createdAt": stamp, "updatedAt": stamp})
			if err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal("could not seed the isolated template page")
	}
	if err := json.Unmarshal(f.call(200, "GET", route+"?resourceType=go-page-ties", owner, "").Body.Bytes(), &page); err != nil ||
		page.Total != 2 || len(page.Data) != 2 || page.Data[0].Slug != "go-public-tie" || page.Data[1].Slug != "go-owned-tie" {
		t.Fatal("equal-time public and owned templates lost the stable merge order or were duplicated")
	}
	const publicPath = route + "?resourceType=go-pagination&tags=%EF%BB%BFgo-page%C2%A0"
	for _, example := range []struct {
		query, first string
		limit, count int
		offset       int64
	}{
		{"&limit=2", "go-template-page-204", 2, 200, 0},
		{"&limit=2&offset=202", "go-template-page-002", 2, 204, 202},
		{"&limit=1&offset=-2", "go-template-page-006", 1, 200, -2},
		{"&limit=2&offset=-1", "", 2, 200, -1},
	} {
		if err := json.Unmarshal(f.call(200, "GET", publicPath+example.query, outsider, "").Body.Bytes(), &page); err != nil ||
			page.Limit != int64(example.limit) || page.Offset != example.offset || page.Total != example.count {
			t.Fatalf("template paging metadata did not match TypeScript for %s", example.query)
		}
		if example.first == "" && len(page.Data) != 0 || example.first != "" && (len(page.Data) != example.limit || page.Data[0].Slug != example.first) {
			t.Fatalf("template page did not match TypeScript slice boundaries for %s", example.query)
		}
	}
}
