package meilisearch_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/search/meilisearch"
	"github.com/molecule-dev/molecule/go/core/search"
)

func TestTaskReceiptAndDocumentNotFoundContract(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer go-meili-fixture" {
			t.Error("provider did not bind the configured endpoint credential")
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /indexes/go-contract/documents":
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"status":"enqueued"}`))
		case "GET /indexes/go-contract/documents/go-missing":
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"code":"document_not_found"}`))
		case "GET /indexes/go-missing/documents/go-record":
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"code":"index_not_found"}`))
		default:
			t.Errorf("unexpected Meilisearch fixture request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)
	t.Setenv("MEILISEARCH_URL", server.URL)
	t.Setenv("MEILISEARCH_API_KEY", "go-meili-fixture")
	provider, err := meilisearch.New(meilisearch.Config{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	if _, err := provider.BulkIndex(ctx, "go-contract", []search.Document{{ID: "go-record", Fields: map[string]any{"title": "go-fixture"}}}); err == nil {
		t.Fatal("a missing task receipt was reported as successful")
	}
	if document, err := provider.Get(ctx, "go-contract", "go-missing"); err != nil || document != nil {
		t.Fatal("a missing document did not return a neutral result")
	}
	if _, err := provider.Get(ctx, "go-missing", "go-record"); err == nil {
		t.Fatal("a missing index was silently reported as an absent document")
	}
}

func TestBulkIndexDistinguishesUnconfirmedTasks(t *testing.T) {
	for _, sample := range []struct {
		name, status string
		failed       int
		wantErr      bool
	}{
		{"unconfirmed", `{"status":"processing"}`, 0, true},
		{"rejected", `{"status":"failed","error":{"code":"invalid_document_id"}}`, 2, false},
	} {
		t.Run(sample.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/indexes/go-index/documents":
					w.WriteHeader(202)
					_, _ = io.WriteString(w, `{"taskUid":7}`)
				case "/tasks/7":
					_, _ = io.WriteString(w, sample.status)
				default:
					t.Error("unexpected Meilisearch task path")
					w.WriteHeader(400)
				}
			}))
			defer server.Close()
			provider, err := meilisearch.New(meilisearch.Config{URL: server.URL, TaskTimeout: 150 * time.Millisecond})
			if err != nil {
				t.Fatal(err)
			}
			result, err := provider.BulkIndex(t.Context(), "go-index", []search.Document{{ID: "go-first"}, {ID: "go-second"}})
			if result.Indexed != 0 || result.Failed != sample.failed || (err != nil) != sample.wantErr {
				t.Fatalf("batch returned %d indexed and %d failed with error %v", result.Indexed, result.Failed, err)
			}
			if sample.wantErr && !errors.Is(err, context.DeadlineExceeded) {
				t.Fatal("unconfirmed indexing task did not preserve the deadline")
			}
			if sample.failed != 0 && (result.Errors["go-first"] == "" || result.Errors["go-second"] == "") {
				t.Fatal("confirmed task rejection did not report document failures")
			}
		})
	}
}
