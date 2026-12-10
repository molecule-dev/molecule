package app

import (
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/moderation/openai"
	"github.com/molecule-dev/molecule/go/core/moderation"
)

func TestApplicationResolvesModerationClassifierWithoutReports(t *testing.T) {
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/moderations" || r.Header.Get("Authorization") != "Bearer go-app-moderation" {
			t.Error("application sent an unexpected classifier request")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"results":[{"flagged":false,"categories":{"spam":false},"category_scores":{"spam":0.1}}]}`)
	}))
	defer endpoint.Close()
	classifier, err := openai.New(openai.Config{APIKey: "go-app-moderation", BaseURL: endpoint.URL})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-moderation-app.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser}, ModerationClassifier: classifier})
	active, err := moderation.RequireClassifier(fixture.runtime.Registry())
	if err != nil || active != classifier || moderation.HasProvider(fixture.runtime.Registry()) {
		t.Fatal("the classifier must resolve independently of the report provider")
	}
	decision, err := active.Check(t.Context(), "go-scoped content", moderation.Options{})
	if err != nil || decision.Flagged || len(decision.Categories) != 1 || decision.Categories[0].Category != "spam" {
		t.Fatal("the application did not receive the expected scoped moderation result")
	}
}
