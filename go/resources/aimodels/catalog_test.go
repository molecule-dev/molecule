package aimodels_test

import (
	"encoding/json"
	"testing"

	"github.com/molecule-dev/molecule/go/resources/aimodels"
)

func TestEmbeddedModelCatalog(t *testing.T) {
	models, err := aimodels.Catalog()
	if err != nil || len(models) == 0 {
		t.Fatalf("cannot load embedded model catalog: %v", err)
	}
	seen := map[string]bool{}
	for _, raw := range models {
		var model struct {
			ID       string `json:"id"`
			Provider string `json:"provider"`
		}
		if err := json.Unmarshal(raw, &model); err != nil {
			t.Fatal(err)
		}
		if model.ID == "" || model.Provider == "" {
			t.Fatal("model definition is missing its identity")
		}
		key := model.Provider + "/" + model.ID
		if seen[key] {
			t.Fatalf("duplicate model definition %q", key)
		}
		seen[key] = true
	}
	models[0][0] = '!'
	reloaded, err := aimodels.Catalog()
	if err != nil || !json.Valid(reloaded[0]) {
		t.Fatal("consumer mutation corrupted the shared catalog")
	}
}
