package openai_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/embeddings/openai"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestOpenAIEmbeddingConvenienceAndCredentialScope(t *testing.T) {
	const key = "go-synthetic-openai-embedding"
	t.Setenv("OPENAI_API_KEY", key)
	t.Setenv("OPENAI_BASE_URL", "")
	var requests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		var body struct {
			Input      []string `json:"input"`
			Model      string   `json:"model"`
			Dimensions int      `json:"dimensions"`
		}
		if r.URL.Path != "/v1/embeddings" || r.Header.Get("Authorization") != "Bearer "+key ||
			json.NewDecoder(r.Body).Decode(&body) != nil || body.Model != "text-embedding-3-small" ||
			body.Dimensions != 2 || len(body.Input) != 1 {
			t.Error("unexpected embeddings request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch body.Input[0] {
		case "go-redirect":
			http.Redirect(w, r, "/go-unexpected", http.StatusTemporaryRedirect)
		case "go-error":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"message":"go-private-upstream-message"}}`))
		default:
			_, _ = w.Write([]byte(`{"model":"text-embedding-3-small","data":[{"index":0,"embedding":[0,1]}]}`))
		}
	}))
	defer srv.Close()
	provider, err := openai.New(openai.Config{BaseURL: srv.URL})
	if err != nil {
		t.Fatal("unexpected endpoint validation failure")
	}
	var missing *secrets.ConfigError
	if _, err := provider.EmbedQuery(t.Context(), "go-query"); !errors.As(err, &missing) || missing.ErrorKey() != "config.notConfigured" ||
		!strings.Contains(missing.Error(), "https://platform.openai.com/api-keys") || requests.Load() != 0 {
		t.Fatal("custom endpoint received the ambient credential or lost its setup error")
	}
	t.Setenv("OPENAI_BASE_URL", srv.URL+"/v1/")
	config := openai.Config{Dimensions: 2, BatchSize: 1}
	provider, err = openai.New(config)
	if err != nil {
		t.Fatal("configured endpoint was rejected")
	}
	if got, err := provider.EmbedQuery(t.Context(), "go-query"); err != nil || len(got) != 2 || got[1] != 1 {
		t.Fatal("query helper lost the configured model, credential, or vector")
	}
	if docs, err := provider.EmbedDocuments(t.Context(), []string{"go-one", "go-two"}); err != nil || len(docs) != 2 || requests.Load() != 3 {
		t.Fatal("document helper did not preserve batching")
	}
	if docs, err := provider.EmbedDocuments(t.Context(), nil); err != nil || docs == nil || len(docs) != 0 || requests.Load() != 3 {
		t.Fatal("empty document helper contacted the vendor")
	}
	if _, err := provider.EmbedQuery(t.Context(), "go-redirect"); err == nil || requests.Load() != 4 {
		t.Fatal("authenticated request followed a redirect")
	}
	if _, err := provider.EmbedQuery(t.Context(), "go-error"); err == nil || strings.Contains(err.Error(), "go-private-upstream-message") || requests.Load() != 5 {
		t.Fatal("vendor error was retried or exposed upstream content")
	}
	config.APIKey = key
	serialized, err := json.Marshal(config)
	if err != nil || strings.Contains(string(serialized), key) || strings.Contains(fmt.Sprintf("%#v %#v", config, provider), key) {
		t.Fatal("OpenAI embeddings configuration leaked its credential")
	}
}

func TestOpenAIEmbeddingConvenienceLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("enable live AI and configure OPENAI_API_KEY")
	}
	provider, err := openai.New(openai.Config{BaseURL: "https://api.openai.com", Dimensions: 16, BatchSize: 1})
	if err != nil {
		t.Fatal("could not configure the OpenAI live provider")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	query, err := provider.EmbedQuery(ctx, "go-sandbox lake query")
	if err != nil || len(query) != 16 {
		t.Fatal("OpenAI live query did not return the requested dimensions")
	}
	docs, err := provider.EmbedDocuments(ctx, []string{"go-sandbox forest", "go-sandbox harbor"})
	if err != nil || len(docs) != 2 || len(docs[0]) != 16 || len(docs[1]) != 16 {
		t.Fatal("OpenAI live document batches did not return the requested vectors")
	}
}
