package app

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/aimodels"
)

type catalogFixtureProvider string

func (p catalogFixtureProvider) Name() string { return string(p) }
func (catalogFixtureProvider) Chat(context.Context, ai.Chat, ai.Emit) error {
	return ai.ErrProvider
}

func TestSQLiteAIModelCatalogHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-model-catalog.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite model catalog fixture")
	}
	modelCatalogHTTP(t, pool)
}

func TestPostgreSQLAIModelCatalogHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL model catalog fixture")
	}
	modelCatalogHTTP(t, pool)
}

func modelCatalogHTTP(t *testing.T, db database.Pool) {
	f := newResourceFixture(t, Config{Database: db, Resources: []Resource{ResourceUser, ResourceAIModels}})
	actor, _ := f.signup("go-ai-catalog-actor")
	const path = "/api/ai/models"
	for _, credential := range []string{"", "go-invalid-session"} {
		denied := f.call(401, "GET", path, credential, "")
		var response httpmiddleware.ErrorBody
		if err := json.Unmarshal(denied.Body.Bytes(), &response); err != nil || response.ErrorKey != "resource.error.unauthorized" ||
			response.Error == "" || strings.Contains(denied.Body.String(), "models") {
			t.Fatal("missing and invalid sessions disclosed AI models or returned the wrong error key")
		}
	}
	if raw := strings.TrimSpace(f.call(200, "GET", path, actor, "").Body.String()); raw != `{"models":[]}` {
		t.Fatalf("unconfigured catalog response shape changed: %s", raw)
	}
	if err := bond.RegisterNamed(f.runtime.Registry(), ai.Category, "openai", catalogFixtureProvider("openai")); err != nil {
		t.Fatal(err)
	}
	read := func(url string) []aimodels.Model {
		t.Helper()
		allowed := f.call(200, "GET", url, actor, "")
		if allowed.Header().Get("Cache-Control") != "no-store" || strings.Contains(allowed.Body.String(), "scheduledPricing") {
			t.Fatal("catalog response was cacheable or exposed a pricing schedule")
		}
		var decoded struct{ Models []aimodels.Model }
		if err := json.Unmarshal(allowed.Body.Bytes(), &decoded); err != nil || len(decoded.Models) == 0 {
			t.Fatalf("active provider had no selectable models: %v", err)
		}
		return decoded.Models
	}
	for _, model := range read(path) {
		if model.Provider != "openai" || !model.Selectable() {
			t.Fatalf("catalog returned inaccessible model %s", model.ID)
		}
	}
	if err := bond.RegisterNamed(f.runtime.Registry(), ai.Category, "xai", catalogFixtureProvider("xai")); err != nil {
		t.Fatal(err)
	}
	sawXAI := false
	for _, model := range read("/ai/models") {
		if !model.Selectable() {
			t.Fatalf("catalog exposed retired or superseded model %s", model.ID)
		}
		if model.Provider == "xai" {
			sawXAI = true
		}
	}
	if !sawXAI {
		t.Fatal("a newly bonded AI provider was not visible in the catalog")
	}
	if _, err := selectResources([]Resource{ResourceAIModels}); err == nil {
		t.Fatal("catalog resource may mount without authenticated user support")
	}
}
