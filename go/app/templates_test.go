package app

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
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
		after.Version != 2+concurrentEdits || string(after.Snapshot) != `"go-scalar {{title}}"` {
		t.Fatal("concurrent version bumps or arbitrary scalar snapshots were lost")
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
}
