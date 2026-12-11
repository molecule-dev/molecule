package gemini_test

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

	"github.com/molecule-dev/molecule/go/bonds/embeddings/gemini"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

type clientFunc func(context.Context, httpclient.Request) (httpclient.Response, error)

func (f clientFunc) Do(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	return f(ctx, request)
}

func TestGeminiEmbeddingCredentialsAndVendorError(t *testing.T) {
	t.Setenv("GOOGLE_AI_API_KEY", "")
	t.Setenv("GEMINI_API_KEY", "")
	const key = "go-synthetic-gemini-embedding"
	var officialRequests int
	official, err := gemini.New(gemini.Config{BaseURL: gemini.DefaultBaseURL, Client: clientFunc(func(_ context.Context, req httpclient.Request) (httpclient.Response, error) {
		officialRequests++
		if req.Header.Get("X-Goog-Api-Key") != key {
			t.Error("official endpoint did not use the late-bound fallback credential")
		}
		return httpclient.Response{Status: 200, Body: []byte(`{"embeddings":[{"values":[1,0]}]}`)}, nil
	})})
	if err != nil {
		t.Fatal("could not configure the official Gemini endpoint")
	}
	var setup *secrets.ConfigError
	if _, err := official.EmbedQuery(t.Context(), "go-query"); !errors.As(err, &setup) || setup.ErrorKey() != "config.notConfigured" ||
		!strings.Contains(setup.Error(), "https://aistudio.google.com/apikey") || officialRequests != 0 {
		t.Fatal("official endpoint contacted the vendor before obtaining its credential")
	}
	t.Setenv("GEMINI_API_KEY", key)
	if vec, err := official.EmbedQuery(t.Context(), "go-query"); err != nil || len(vec) != 2 || officialRequests != 1 {
		t.Fatal("official endpoint did not pick up its updated configuration")
	}
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("X-Goog-Api-Key") != "" || r.URL.Path != "/v1beta/models/"+gemini.DefaultModel+":batchEmbedContents" {
			t.Error("gateway received the wrong path or an ambient credential")
		}
		var body struct {
			Requests []struct {
				Content struct{ Parts []struct{ Text string } }
			}
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || len(body.Requests) != 1 || len(body.Requests[0].Content.Parts) != 1 {
			t.Error("gateway received an invalid embedding request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch body.Requests[0].Content.Parts[0].Text {
		case "title: none | text: go-document":
			_, _ = fmt.Fprint(w, `{"embeddings":[{"values":[1,0]}]}`)
		case "task: search result | query: go-denied":
			w.WriteHeader(http.StatusForbidden)
			_, _ = fmt.Fprint(w, `{"error":{"status":"PERMISSION_DENIED","message":"go-vendor-private-detail"}}`)
		default:
			t.Error("Gemini task prefix changed on the wire")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	config := gemini.Config{BaseURL: server.URL + "/v1beta"}
	gateway, err := gemini.New(config)
	if err != nil {
		t.Fatal("could not configure the keyless Gemini gateway")
	}
	if documents, err := gateway.EmbedDocuments(t.Context(), []string{"go-document"}); err != nil || len(documents) != 1 {
		t.Fatal("Gemini document helper did not read the gateway vector")
	}
	var problem *gemini.Error
	if _, err := gateway.EmbedQuery(t.Context(), "go-denied"); !errors.As(err, &problem) || problem.Status != 403 ||
		problem.Code != "PERMISSION_DENIED" || strings.Contains(err.Error(), "go-vendor-private-detail") || requests.Load() != 2 {
		t.Fatal("Gemini vendor error lost its code, leaked its body, or was retried")
	}
	config.APIKey = key
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), key) || strings.Contains(fmt.Sprintf("%#v %#v", config, gateway), key) {
		t.Fatal("Gemini configuration exposed a credential")
	}
}

func TestGeminiEmbeddingConvenienceLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" || os.Getenv("GOOGLE_AI_API_KEY") == "" && os.Getenv("GEMINI_API_KEY") == "" {
		t.Skip("enable live AI and configure the Gemini API key")
	}
	provider, err := gemini.New(gemini.Config{BaseURL: gemini.DefaultBaseURL, Dimensions: 128, BatchSize: 1})
	if err != nil {
		t.Fatal("could not configure the Gemini live provider")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	query, err := provider.EmbedQuery(ctx, "go-sandbox lake query")
	if err != nil || len(query) != 128 {
		t.Fatal("Gemini live query did not return the requested dimensions")
	}
	docs, err := provider.EmbedDocuments(ctx, []string{"go-sandbox forest", "go-sandbox harbor"})
	if err != nil || len(docs) != 2 || len(docs[0]) != 128 || len(docs[1]) != 128 {
		t.Fatal("Gemini live document batches did not return the requested vectors")
	}
}
