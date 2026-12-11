package meilisearch_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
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

func TestSearchPreservesNumericIDsAndEmptyFacets(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/indexes/go-shared/search" {
			t.Error("unexpected Meilisearch search request")
		}
		_, _ = io.WriteString(w, `{"hits":[{"id":42,"title":"go-document","_rankingScore":0.85,"_formatted":{"title":"<em>go</em>-document"}}],"estimatedTotalHits":3,"facetDistribution":{"tag":{}}}`)
	}))
	t.Cleanup(server.Close)
	provider, err := meilisearch.New(meilisearch.Config{URL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	result, err := provider.Search(t.Context(), "go-shared", search.Query{Highlight: true, Facets: []string{"tag"}})
	if err != nil || len(result.Hits) != 1 || result.Total != 3 || result.Facets["tag"] == nil || len(result.Facets["tag"]) != 0 {
		t.Fatalf("search lost the hit count or an empty facet: %+v %v", result, err)
	}
	hit := result.Hits[0]
	if hit.ID != "42" || hit.Document["id"] != float64(42) || hit.Document["_formatted"] != nil ||
		hit.Score != 0.85 || len(hit.Highlights["title"]) != 1 {
		t.Fatalf("search changed the public hit shape: %+v", hit)
	}
}

func TestSuggestionsPreserveResponseOrderAndOptionalFieldSelection(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/indexes/go-suggestions/search" {
			t.Error("unexpected Meilisearch suggestion request")
		}
		var request struct {
			Q                    string
			Limit                int
			ShowRankingScore     bool
			AttributesToSearchOn []string
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil || !request.ShowRankingScore {
			t.Error("suggestion request did not ask for ranking")
		}
		if request.Q == "go-preferred" && (request.Limit != 1 || len(request.AttributesToSearchOn) != 1 || request.AttributesToSearchOn[0] != "article") {
			t.Error("suggestion request omitted the preferred field or limit")
		}
		_, _ = io.WriteString(w, `{"hits":[{"id":"go-item","_metadata":"go-private","title":"Go Title","article":"Go Article","_rankingScore":0.7},{"id":"go-empty","rank":2,"_rankingScore":0.4}]}`)
	}))
	t.Cleanup(server.Close)
	provider, err := meilisearch.New(meilisearch.Config{URL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	defaultResults, err := provider.Suggest(t.Context(), "go-suggestions", "go-default", search.SuggestOptions{})
	if err != nil || len(defaultResults) != 2 || defaultResults[0].Text != "Go Title" || defaultResults[0].Score != 0.7 || defaultResults[1].Text != "" {
		t.Fatalf("suggestions lost response order, rank or empty results: %+v %v", defaultResults, err)
	}
	filtered, err := provider.Suggest(t.Context(), "go-suggestions", "go-preferred", search.SuggestOptions{Limit: 1, Fields: []string{"article"}})
	if err != nil || len(filtered) != 1 || filtered[0].Text != "Go Article" {
		t.Fatalf("suggestions did not use the preferred text field: %+v %v", filtered, err)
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

func TestTaskWaitUsesCallerContext(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var polls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /indexes/go-wait/documents":
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"taskUid":0}`)
		case "GET /tasks/0":
			if polls.Add(1) == 2 {
				cancel()
			}
			_, _ = io.WriteString(w, `{"status":"enqueued"}`)
		case "POST /indexes/go-unknown/documents":
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"taskUid":1}`)
		case "GET /tasks/1":
			_, _ = io.WriteString(w, `{"status":"unrecognized"}`)
		default:
			t.Error("unexpected Meilisearch task request")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)
	provider, err := meilisearch.New(meilisearch.Config{URL: server.URL, DisableTaskTimeout: true})
	if err != nil {
		t.Fatal(err)
	}
	item := search.Document{ID: "go-item", Fields: map[string]any{"title": "go-wait"}}
	if err = provider.Index(ctx, "go-wait", item); !errors.Is(err, context.Canceled) || polls.Load() != 2 {
		t.Fatalf("explicit waiting policy lost caller cancellation: %v", err)
	}
	bounded, stop := context.WithTimeout(t.Context(), time.Second)
	defer stop()
	if err = provider.Index(bounded, "go-unknown", item); err == nil || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("invalid task state was accepted or polled until timeout: %v", err)
	}
	if _, err = meilisearch.New(meilisearch.Config{URL: server.URL, TaskTimeout: time.Second, DisableTaskTimeout: true}); err == nil {
		t.Fatal("conflicting task timing options were accepted")
	}
}
