package pinecone_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/vectorstore/pinecone"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
)

func TestPineconeServerlessVectorWire(t *testing.T) {
	const fakeKey = "go-pinecone-protocol-test"
	ctx := t.Context()
	var state sync.Mutex
	var describeCount, upserted int
	collectionMetric := "euclidean"
	content := "go-indexed document content"
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		state.Lock()
		defer state.Unlock()
		if r.Header.Get("Api-Key") != fakeKey || r.Header.Get("X-Pinecone-Api-Version") != "2026-04" {
			t.Error("Pinecone API authentication or version header missing")
			http.Error(w, "authentication failed", 401)
			return
		}
		write := func(body any) { _ = json.NewEncoder(w).Encode(body) }
		decode := func(body any) bool {
			if err := json.NewDecoder(r.Body).Decode(body); err != nil {
				t.Errorf("decode request for %s: %v", r.URL.Path, err)
				http.Error(w, "invalid request", 400)
				return false
			}
			return true
		}
		descriptor := func(name, host string, ready bool) map[string]any {
			return map[string]any{"name": name, "dimension": 2, "metric": collectionMetric, "host": host, "status": map[string]any{"ready": ready}}
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /indexes":
			var body map[string]any
			if !decode(&body) {
				return
			}
			expected := map[string]any{"name": "go-fixture-notes", "dimension": float64(2), "metric": "euclidean",
				"spec": map[string]any{"serverless": map[string]any{"cloud": "aws", "region": "us-east-1"}}}
			if !reflect.DeepEqual(body, expected) {
				t.Error("wrong serverless create payload")
			}
			write(descriptor("go-fixture-notes", server.URL, false))
		case "GET /indexes":
			write(map[string]any{"indexes": []map[string]string{{"name": "go-fixture-zoom"}, {"name": "unrelated-index"}, {"name": "go-fixture-notes"}}})
		case "GET /indexes/go-fixture-notes":
			describeCount++
			write(descriptor("go-fixture-notes", server.URL, describeCount >= 2))
		case "GET /indexes/go-fixture-untrusted":
			write(descriptor("go-fixture-untrusted", "https://other.example.test", true))
		case "GET /indexes/go-fixture-missing":
			w.WriteHeader(http.StatusNotFound)
		case "POST /vectors/upsert":
			var body struct {
				Vectors []struct {
					ID       string
					Values   []float64
					Metadata map[string]any
				} `json:"vectors"`
			}
			if !decode(&body) {
				return
			}
			if upserted == 0 {
				if len(body.Vectors) != 100 || body.Vectors[0].ID != "go-doc-0" || !slices.Equal(body.Vectors[0].Values, []float64{1, 0}) ||
					body.Vectors[0].Metadata["_content"] != content || body.Vectors[0].Metadata["type"] != "note" {
					t.Error("first batch does not match the Pinecone SDK wire shape")
				}
			} else if len(body.Vectors) != 1 || body.Vectors[0].ID != "go-doc-100" {
				t.Error("second upsert batch was not split at 100 vectors")
			}
			upserted += len(body.Vectors)
			write(map[string]int{"upsertedCount": len(body.Vectors)})
		case "POST /query":
			var body struct {
				TopK            int
				IncludeMetadata bool
				IncludeValues   bool
				Filter          map[string]any
				Vector          []float64
			}
			if !decode(&body) {
				return
			}
			expectedFilter := map[string]any{"$and": []any{
				map[string]any{"type": map[string]any{"$eq": "note"}}, map[string]any{"rank": map[string]any{"$gte": float64(1)}},
			}}
			if body.TopK != 10 || !body.IncludeMetadata || !body.IncludeValues || !slices.Equal(body.Vector, []float64{1, 0}) || !reflect.DeepEqual(body.Filter, expectedFilter) {
				t.Error("query controls differ from the Pinecone SDK wire shape")
			}
			write(map[string]any{"matches": []any{
				map[string]any{"id": "go-doc-0", "values": []float64{1, 0}, "score": 0.25, "metadata": map[string]any{"_content": content, "type": "note"}},
				map[string]any{"id": "go-doc-1", "values": []float64{0, 1}, "score": 9},
			}})
		case "GET /vectors/fetch":
			if !slices.Equal(r.URL.Query()["ids"], []string{"go-not-found", "go-doc-0", "go-doc-0"}) {
				t.Error("fetch query did not retain the requested IDs")
			}
			write(map[string]any{"vectors": map[string]any{"go-doc-0": map[string]any{"id": "go-doc-0", "values": []float64{1, 0}, "metadata": map[string]any{"_content": content}}}})
		case "POST /vectors/delete":
			var body map[string][]string
			if decode(&body) && !reflect.DeepEqual(body, map[string][]string{"ids": {"go-doc-0"}}) {
				t.Error("unexpected delete payload")
			}
			write(map[string]any{})
		case "DELETE /indexes/go-fixture-notes":
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected Pinecone request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	p, err := pinecone.New(pinecone.Config{APIURL: server.URL, APIKey: fakeKey, IndexPrefix: "go-fixture-", PollInterval: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Create(ctx, vectorstore.Collection{Name: "notes", Dimension: 2, Metric: vectorstore.Euclidean}); err != nil {
		t.Fatal(err)
	}
	if collections, err := p.Collections(ctx); err != nil || !slices.Equal(collections, []string{"notes", "zoom"}) {
		t.Fatalf("collection selection = %v, %v", collections, err)
	}
	entries := make([]vectorstore.Record, 101)
	for index := range entries {
		entries[index] = vectorstore.Record{ID: fmt.Sprintf("go-doc-%d", index), Embedding: []float64{1, 0}}
	}
	entries[0].Content = &content
	entries[0].Metadata = map[string]any{"type": "note", "rank": 1}
	if err := p.Upsert(ctx, "notes", entries); err != nil || len(entries[0].Metadata) != 2 {
		t.Fatalf("upsert failed or mutated the caller's metadata: %v", err)
	}
	threshold := 0.5
	query := vectorstore.Query{Collection: "notes", Embedding: []float64{1, 0}, MinScore: &threshold,
		Filters: []vectorstore.Filter{{Field: "type", Operator: "eq", Value: "note"}, {Field: "rank", Operator: "gte", Value: 1}}}
	results, err := p.Query(ctx, query)
	if err != nil || len(results) != 1 || results[0].Score != 0.8 || results[0].Record.Content == nil || *results[0].Record.Content != content ||
		!reflect.DeepEqual(results[0].Record.Metadata, map[string]any{"type": "note"}) {
		t.Fatalf("vector query result = %v, %v", results, err)
	}
	if items, err := p.Fetch(ctx, "notes", []string{"go-not-found", "go-doc-0", "go-doc-0"}); err != nil || len(items) != 1 || items[0].ID != "go-doc-0" || items[0].Metadata != nil {
		t.Fatalf("fetch = %v, %v", items, err)
	}
	if err := p.Delete(ctx, "notes", []string{"go-doc-0"}); err != nil {
		t.Fatal(err)
	}
	if err := p.DeleteCollection(ctx, "notes"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Fetch(ctx, "missing", []string{"go-doc-0"}); !errors.Is(err, vectorstore.ErrMissingCollection) {
		t.Fatalf("missing index = %v", err)
	}
	if _, err := p.Fetch(ctx, "untrusted", []string{"go-doc-0"}); err == nil || err.Error() != "pinecone: untrusted data endpoint" {
		t.Fatalf("untrusted host = %v", err)
	}
	state.Lock()
	defer state.Unlock()
	if describeCount < 2 || upserted != 101 {
		t.Fatalf("observed %d descriptions and %d upserted vectors", describeCount, upserted)
	}
}
