package app

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/project"
)

func TestSQLiteProjectsHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-projects.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	t.Cleanup(func() { _ = pool.Close() })
	seedProjectWithoutRegion(t, pool, projectSchema[0])
	projectsHTTP(t, pool)
}

func TestPostgreSQLProjectsHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture could not open")
	}
	t.Cleanup(func() { _ = pool.Close() })
	schema := strings.NewReplacer(
		`"packages" TEXT`, `"packages" JSONB`, `"brandingSpec" TEXT`, `"brandingSpec" JSONB`,
		`"envVars" TEXT`, `"envVars" JSONB`, `"settings" TEXT`, `"settings" JSONB`,
	).Replace(projectSchema[0])
	seedProjectWithoutRegion(t, pool, schema)
	projectsHTTP(t, pool)
}

const (
	legacyProjectOwner = "20000000-0000-4000-8000-000000000001"
	legacyProjectID    = "20000000-0000-4000-8000-000000000002"
)

func seedProjectWithoutRegion(t *testing.T, pool database.Pool, schema string) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), userSchema[0]); err != nil {
		t.Fatal("could not initialize the legacy project user schema")
	}
	if _, err := pool.Exec(t.Context(), strings.Replace(schema, `"productionRegion" TEXT, `, "", 1)); err != nil {
		t.Fatal("could not initialize the legacy project schema")
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO "users" ("id", "username", "createdAt", "updatedAt")
		VALUES ($1, 'go-legacy-project-owner', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`, legacyProjectOwner); err != nil {
		t.Fatal("could not seed the legacy project owner")
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO "projects" ("id", "userId", "name", "slug", "createdAt", "updatedAt")
		VALUES ($1, $2, 'Go legacy project', 'go-legacy-project', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`, legacyProjectID, legacyProjectOwner); err != nil {
		t.Fatal("could not seed the legacy project")
	}
}

func projectsHTTP(t *testing.T, pool database.Pool) {
	const entries = "/api/projects"
	sink := &capturedAnalytics{events: make(chan analytics.Event, 8)}
	f := newResourceFixture(t, Config{Database: pool, Analytics: sink,
		Resources: []Resource{ResourceUser, ResourceProject, ResourceTag, ResourceVersionHistory, ResourceTrash}})
	t.Cleanup(func() { _ = f.runtime.Close() })
	owner, id := f.signup("go-project-owner")
	outsider, _ := f.signup("go-project-outsider")
	read := func(body []byte) project.Project {
		t.Helper()
		var result project.Project
		if err := json.Unmarshal(body, &result); err != nil || !isID(result.ID) || result.CreatedAt == "" {
			t.Fatal("project did not return its required fields")
		}
		return result
	}
	f.call(401, "GET", entries, "", "")
	if empty := f.call(200, "GET", entries, owner, ""); empty.Body.String() != "[]" {
		t.Fatal("empty list did not return an array")
	}
	if missing := f.call(400, "POST", entries, owner, `{"projectType":"api"}`); !strings.Contains(missing.Body.String(), "project.error.nameAndTypeRequired") {
		t.Fatal("missing name did not return the original validation key")
	}
	f.call(400, "POST", entries, owner, `{"name":"Go project","projectType":"go-invalid"}`)
	first := read(f.call(201, "POST", entries, owner, `{"name":"Go café","projectType":"api","template":"go-seed","framework":"go","packages":["go-example"],"userId":"go-forged","productionRegion":"go-zone"}`).Body.Bytes())
	second := read(f.call(201, "POST", entries, outsider, `{"name":"Go cafe","projectType":"full-stack"}`).Body.Bytes())
	if first.Slug != "go-cafe" || second.Slug != "go-cafe-2" || first.UserID != id || len(first.Packages) != 1 ||
		len(second.Packages) != 0 || first.SandboxStatus != "stopped" || first.TemplateSlug != nil || first.EnvVars == nil || first.Settings == nil ||
		first.ProductionRegion == nil || *first.ProductionRegion != "go-zone" || second.ProductionRegion != nil {
		t.Fatal("project allocation changed slug, owner or defaults")
	}
	key := entries + "/" + first.ID
	forbidden := f.call(403, "GET", key, outsider, "")
	missing := f.call(403, "GET", entries+"/go-invalid", outsider, "")
	if forbidden.Body.String() != missing.Body.String() {
		t.Fatal("project authorization leaked whether the other tenant's record exists")
	}
	f.call(403, "PATCH", key, outsider, `{"name":"Go outsider"}`)
	f.call(403, "DELETE", key, outsider, "")
	var list []project.Project
	if err := json.Unmarshal(f.call(200, "GET", entries+"?userId=go-forged", owner, "").Body.Bytes(), &list); err != nil ||
		len(list) != 1 || list[0].ID != first.ID {
		t.Fatal("query input bypassed project owner scope")
	}
	firstPatch := `{"name":"Go patch","projectType":"app","framework":null,"templateSlug":"go-starter","packages":["go-one","go-two"],"brandingSpec":{"appName":"Go example","source":"user"},"settings":{"model":"go-1","limits":{"try":2}},"envVars":{"GO_MODE":"fixture"},"sandboxId":"go-sandbox","sandboxStatus":"queued","productionRegion":"go-ignored"}`
	updated := read(f.call(200, "PATCH", key, owner, firstPatch).Body.Bytes())
	if updated.Type != project.App || updated.Framework != nil || updated.TemplateSlug == nil || *updated.TemplateSlug != "go-starter" ||
		updated.SandboxID == nil || updated.SandboxStatus != "queued" || len(updated.Packages) != 2 || len(updated.BrandingSpec) != 2 || updated.Slug != first.Slug ||
		updated.ProductionRegion == nil || *updated.ProductionRegion != "go-zone" {
		t.Fatal("project update did not persist its public writable fields")
	}
	updated = read(f.call(200, "PATCH", key, owner, `{"brandingSpec":null,"templateSlug":null,"sandboxId":null,"settings":{"effort":"go-high"},"envVars":{"GO_OTHER":"fixture"}}`).Body.Bytes())
	if updated.BrandingSpec != nil || updated.TemplateSlug != nil || updated.SandboxID != nil ||
		len(updated.Settings) != 3 || len(updated.EnvVars) != 2 || updated.Name != "Go patch" {
		t.Fatal("project patch did not preserve sibling keys or support explicit clears")
	}
	f.call(400, "PATCH", key, owner, `{"projectType":"go-invalid"}`)
	f.call(400, "PATCH", key, owner, `{"sandboxStatus":"go-invalid"}`)
	service := project.New(pool.(database.Stores).DataStore().(database.TransactionalDataStore), nil)
	legacy, err := service.Get(t.Context(), legacyProjectOwner, legacyProjectID)
	if err != nil || legacy.ProductionRegion != nil || legacy.Name != "Go legacy project" {
		t.Fatal("the project migration altered an existing row")
	}
	var wg sync.WaitGroup
	const writers = 8
	for seq := range writers {
		wg.Go(func() {
			name := fmt.Sprintf("go-option-%d", seq)
			input := project.UpdateInput{Settings: map[string]json.RawMessage{name: json.RawMessage("true")}}
			if _, err := service.Update(t.Context(), id, first.ID, input); err != nil {
				t.Errorf("concurrent update failed: %v", err)
			}
		})
	}
	wg.Wait()
	updated = read(f.call(200, "GET", key, owner, "").Body.Bytes())
	if len(updated.Settings) != 3+writers {
		t.Fatal("concurrent patches lost a project settings key")
	}

	f.call(201, "POST", key+"/versions", owner, `{"snapshot":{"name":"Go patch"}}`)
	f.call(404, "GET", key+"/versions", outsider, "")
	f.call(201, "POST", key+"/trash", owner, `{"snapshot":{"name":"Go patch"}}`)
	f.call(404, "POST", key+"/trash", outsider, `{"snapshot":{"name":"Go patch"}}`)
	f.call(204, "DELETE", key, owner, "")
	f.call(403, "GET", key, owner, "")
	f.call(404, "GET", key+"/versions", owner, "")
	for _, name := range []string{"project.created", "project.created", "project.deleted"} {
		select {
		case event := <-sink.events:
			if event.Name != name || event.Properties["envVars"] != nil || event.Properties["settings"] != nil {
				t.Fatal("project analytics emitted wrong event or included private data")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("project analytics event was not delivered")
		}
	}
}
