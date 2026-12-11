package molecule_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/embeddings/molecule"
)

func TestHostedEmbeddingBatches(t *testing.T) {
	inputs := make([]string, molecule.MaxInputs+1)
	inputs[0] = "go-first"
	batches, err := molecule.BatchInputs(inputs)
	if err != nil || len(batches) != 2 || len(batches[0]) != molecule.MaxInputs || len(batches[1]) != 1 {
		t.Fatal("hosted input count limit was lost")
	}
	inputs[0] = "go-changed"
	if batches[0][0] != "go-first" {
		t.Fatal("prepared inputs share storage with the caller")
	}
	text := strings.Repeat("🍀", molecule.MaxCharsPerInput/2)
	inputs = make([]string, molecule.MaxTotalChars/molecule.MaxCharsPerInput+1)
	for i := range inputs {
		inputs[i] = text
	}
	batches, err = molecule.BatchInputs(inputs)
	if err != nil || len(batches) != 2 || len(batches[1]) != 1 {
		t.Fatal("hosted cumulative UTF-16 limit was lost")
	}
	var problem *molecule.ServiceError
	if _, err := molecule.BatchInputs([]string{text + "!"}); !errors.As(err, &problem) || problem.Status != 413 ||
		problem.Key != "hostedServices.error.inputTooLarge" {
		t.Fatal("oversized hosted input lost its status and service key")
	}
}

func TestHostedEmbeddingHelpersAndCredentialScope(t *testing.T) {
	const key = "go-synthetic-hosted-embedding"
	t.Setenv("MOLECULE_API_KEY", key)
	t.Setenv("MOLECULE_SERVICES_URL", "")
	var requests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.URL.Path != "/api/v1/services/embeddings/embed" || r.Header.Get("Authorization") != "Bearer "+key {
			t.Error("unexpected hosted embeddings path or authorization")
		}
		var body struct {
			Input []string
			Model string
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || len(body.Input) != 1 || body.Model != "text-embedding-3-small" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch body.Input[0] {
		case "go-redirect":
			http.Redirect(w, r, "/go-unexpected", http.StatusTemporaryRedirect)
		case "go-budget":
			w.WriteHeader(http.StatusPaymentRequired)
			_, _ = fmt.Fprint(w, `{"error":"go-private-detail","errorKey":"broker.error.budgetExceeded"}`)
		default:
			_, _ = fmt.Fprint(w, `{"embeddings":[[1,0]],"model":"text-embedding-3-small","usage":{"promptTokens":1,"totalTokens":1}}`)
		}
	}))
	defer srv.Close()
	config := molecule.Config{ServicesURL: srv.URL + "/api/v1/services"}
	provider, err := molecule.New(config)
	if err != nil {
		t.Fatal("could not configure fixture hosted endpoint")
	}
	var problem *molecule.ServiceError
	if _, err := provider.EmbedQuery(t.Context(), "go-query"); !errors.As(err, &problem) || problem.Status != 401 ||
		!strings.Contains(err.Error(), "MOLECULE_API_KEY") || requests.Load() != 0 {
		t.Fatal("fixture endpoint obtained the ambient credential or lost the setup error")
	}
	t.Setenv("MOLECULE_SERVICES_URL", config.ServicesURL+"/")
	provider, err = molecule.New(molecule.Config{})
	if err != nil {
		t.Fatal("configured hosted endpoint was rejected")
	}
	if result, err := provider.EmbedQuery(t.Context(), "go-query"); err != nil || len(result) != 2 {
		t.Fatal("query helper did not return the configured vector")
	}
	if result, err := provider.EmbedDocuments(t.Context(), []string{"go-doc"}); err != nil || len(result) != 1 || requests.Load() != 2 {
		t.Fatal("document helper did not return the configured vector")
	}
	if empty, err := provider.EmbedDocuments(t.Context(), nil); err != nil || len(empty) != 0 || empty == nil || requests.Load() != 2 {
		t.Fatal("empty hosted batch contacted the service")
	}
	if _, err := provider.EmbedQuery(t.Context(), "go-redirect"); !errors.As(err, &problem) || problem.Status != 307 || requests.Load() != 3 {
		t.Fatal("authenticated request followed a redirect")
	}
	if _, err := provider.EmbedQuery(t.Context(), "go-budget"); !errors.As(err, &problem) || problem.Status != 402 ||
		problem.Key != "broker.error.budgetExceeded" || strings.Contains(err.Error(), "go-private-detail") || requests.Load() != 4 {
		t.Fatal("hosted refusal lost its status, exposed its body, or was retried")
	}
	config.APIKey = key
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), key) || strings.Contains(fmt.Sprintf("%#v %#v", config, provider), key) {
		t.Fatal("hosted embeddings configuration exposed a credential")
	}
}
