package pinecone_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/vectorstore/pinecone"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
)

func TestPineconePublishedTypeScriptInterchange(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_PINECONE_NODE_DIR")
	if fixture == "" {
		t.Skip("set MOLECULE_TEST_PINECONE_NODE_DIR to the pinned npm fixture")
	}
	const fixtureKey = "go-pinecone-published-fixture"
	const fixtureIndex = "go-fixture-notes"
	type record struct {
		ID       string         `json:"id"`
		Values   []float64      `json:"values"`
		Metadata map[string]any `json:"metadata"`
		Score    float64        `json:"score,omitempty"`
	}
	var lock sync.Mutex
	var names = map[string]string{"go-fixture-zeta": "cosine", "other-notes": "euclidean"}
	var data = make(map[string]record)
	var requests, descriptions int
	var batches []int
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lock.Lock()
		defer lock.Unlock()
		requests++
		if r.Header.Get("Api-Key") != fixtureKey || r.Header.Get("X-Pinecone-Api-Version") != "2026-04" {
			t.Error("missing Pinecone key or API version header")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		write := func(value any) {
			w.Header().Set("Content-Type", "application/json")
			if err := json.NewEncoder(w).Encode(value); err != nil {
				t.Error(err)
			}
		}
		read := func(value any) bool {
			if err := json.NewDecoder(r.Body).Decode(value); err != nil {
				t.Errorf("decode Pinecone %s: %v", r.URL.Path, err)
				w.WriteHeader(http.StatusBadRequest)
				return false
			}
			return true
		}
		index := func(name, metric string, ready bool) map[string]any {
			return map[string]any{
				"name": name, "metric": metric, "dimension": 2, "host": "go-fixture-notes.pinecone.io",
				"spec":   map[string]any{"serverless": map[string]string{"cloud": "gcp", "region": "us-central1"}},
				"status": map[string]any{"ready": ready, "state": "Ready"},
			}
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /indexes":
			var request struct {
				Name, Metric string
				Dimension    int
				Spec         struct {
					Serverless struct{ Cloud, Region string }
				}
			}
			if !read(&request) {
				return
			}
			if request.Name != fixtureIndex || request.Metric != "dotproduct" || request.Dimension != 2 ||
				request.Spec.Serverless.Cloud != "gcp" || request.Spec.Serverless.Region != "us-central1" {
				t.Errorf("unexpected serverless index settings: %+v", request)
			}
			names[request.Name] = request.Metric
			write(index(request.Name, request.Metric, false))
		case "GET /indexes":
			result := make([]any, 0, len(names))
			for name, metric := range names {
				result = append(result, index(name, metric, true))
			}
			write(map[string]any{"indexes": result})
		case "GET /indexes/" + fixtureIndex:
			descriptions++
			metric, ok := names[fixtureIndex]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			write(index(fixtureIndex, metric, true))
		case "DELETE /indexes/" + fixtureIndex:
			delete(names, fixtureIndex)
			clear(data)
			w.WriteHeader(http.StatusNoContent)
		case "POST /vectors/upsert":
			var request struct{ Vectors []record }
			if !read(&request) {
				return
			}
			batches = append(batches, len(request.Vectors))
			for _, vector := range request.Vectors {
				data[vector.ID] = vector
			}
			write(map[string]int{"upsertedCount": len(request.Vectors)})
		case "GET /vectors/fetch":
			records := make(map[string]record)
			for _, id := range r.URL.Query()["ids"] {
				if vector, ok := data[id]; ok {
					records[id] = vector
				}
			}
			write(map[string]any{"vectors": records})
		case "POST /query":
			var request struct {
				Vector                         []float64
				TopK                           int
				IncludeValues, IncludeMetadata bool
				Filter                         map[string]map[string]float64
			}
			if !read(&request) {
				return
			}
			if request.TopK != 7 || !slices.Equal(request.Vector, []float64{1, 0}) ||
				!request.IncludeValues || !request.IncludeMetadata || request.Filter["priority"]["$lt"] != 5 {
				t.Errorf("unexpected Pinecone query: %+v", request)
			}
			above, below := data["go-ts-0"], data["go-ts-1"]
			above.Score, below.Score = 2.25, 0.75
			write(map[string]any{"matches": []record{above, below}})
		case "POST /vectors/delete":
			var request struct{ IDs []string }
			if !read(&request) {
				return
			}
			for _, id := range request.IDs {
				delete(data, id)
			}
			write(map[string]any{})
		default:
			t.Errorf("unexpected Pinecone request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	ctx := t.Context()
	p, err := pinecone.New(pinecone.Config{
		APIURL: server.URL, APIKey: fixtureKey, IndexPrefix: "go-fixture-", Transport: fixtureTransport{local: server.URL},
		Cloud: "gcp", Region: "us-central1", DefaultMetric: vectorstore.InnerProduct, PollInterval: time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	node := func(action string) {
		t.Helper()
		command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedPineconeScript, server.URL, fixtureKey, action)
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		if output, err := command.CombinedOutput(); err != nil {
			t.Fatalf("published Pinecone %s: %v\n%s", action, err, output)
		}
	}
	node("create")
	if collections, err := p.Collections(ctx); err != nil || !slices.Equal(collections, []string{"notes", "zeta"}) {
		t.Fatalf("collection listing = %v, %v", collections, err)
	}
	found, err := p.Fetch(ctx, "notes", []string{"go-ts-0", "go-absent"})
	if err != nil || len(found) != 1 || found[0].ID != "go-ts-0" || found[0].Content == nil ||
		*found[0].Content != "go–TypeScript" || found[0].Metadata["priority"] != float64(2) || len(found[0].Metadata) != 1 {
		t.Fatalf("fetch TypeScript data = %v, %v", found, err)
	}
	minScore := 1.0
	query := vectorstore.Query{Collection: "notes", TopK: 7, Embedding: []float64{1, 0}, MinScore: &minScore,
		Filters: []vectorstore.Filter{{Field: "priority", Operator: "lt", Value: 5}}}
	got, err := p.Query(ctx, query)
	if err != nil || len(got) != 1 || got[0].Record.ID != "go-ts-0" || got[0].Score != 2.25 {
		t.Fatalf("dot product query = %v, %v", got, err)
	}
	if err := p.Delete(ctx, "notes", []string{"go-ts-0"}); err != nil {
		t.Fatal(err)
	}
	content := "go–Go"
	if err := p.Upsert(ctx, "notes", []vectorstore.Record{
		{ID: "go-native", Embedding: []float64{0, 1}, Content: &content, Metadata: map[string]any{"kind": "note", "_content": "overridden"}},
		{ID: "go-legacy", Embedding: []float64{0, 1}, Metadata: map[string]any{"_content": "go–legacy"}},
	}); err != nil {
		t.Fatal(err)
	}
	node("consume")
	if _, err := p.Fetch(ctx, "notes", []string{"go-native"}); !errors.Is(err, vectorstore.ErrMissingCollection) {
		t.Fatalf("collection deleted by TypeScript = %v", err)
	}
	if err := p.Create(ctx, vectorstore.Collection{Name: "notes", Dimension: 2}); err != nil {
		t.Fatal(err)
	}
	if err := p.DeleteCollection(ctx, "notes"); err != nil {
		t.Fatal(err)
	}
	lock.Lock()
	defer lock.Unlock()
	if requests < 16 || descriptions < 6 || !slices.Equal(batches, []int{100, 1, 2}) {
		t.Fatalf("observed %d requests, %d descriptions and upsert batches %v", requests, descriptions, batches)
	}
}

// fixtureTransport keeps the real data host validation while serving all SDK traffic locally.
type fixtureTransport struct{ local string }

func (transport fixtureTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if request.URL.Host == "go-fixture-notes.pinecone.io" {
		local := strings.TrimPrefix(transport.local, "http://")
		request = request.Clone(request.Context())
		request.URL.Host, request.URL.Scheme, request.Host = local, "http", local
	}
	if request.URL.Scheme != "http" || "http://"+request.URL.Host != transport.local {
		return nil, errors.New("unexpected non-fixture network origin")
	}
	return http.DefaultTransport.RoundTrip(request)
}

const publishedPineconeScript = `
import assert from 'node:assert/strict'
const [local, key, action] = process.argv.slice(1)
const fetch = globalThis.fetch
globalThis.fetch = (url, options) => {
  const original = new URL(url)
  assert.ok(['api.pinecone.io', 'go-fixture-notes.pinecone.io'].includes(original.hostname))
  return fetch(new URL(original.pathname + original.search, local), options)
}
const { createProvider } = await import('@molecule/api-ai-vector-store-pinecone')
const provider = createProvider({ apiKey: key, indexPrefix: 'go-fixture-', cloud: 'gcp', region: 'us-central1',
  defaultMetric: 'inner_product' })
if (action === 'create') {
  await provider.createCollection({ name: 'notes', dimension: 2 })
  assert.deepEqual(await provider.listCollections(), ['notes', 'zeta'])
  await provider.upsert({ collection: 'notes', records: Array.from({ length: 101 }, (_, index) => ({
    id: 'go-ts-' + index, embedding: [1, 0], ...(index === 0 ? { content: 'go–TypeScript', metadata: { priority: 2 } } : {}),
  })) })
  const results = await provider.query({ collection: 'notes', embedding: [1, 0], topK: 7, minScore: 1,
    filter: [{ field: 'priority', operator: 'lt', value: 5 }] })
  assert.deepEqual(results, [{ record: { id: 'go-ts-0', embedding: [1, 0], content: 'go–TypeScript',
    metadata: { priority: 2 } }, score: 2.25 }])
} else {
  const records = await provider.fetch({ collection: 'notes', ids: ['go-ts-0', 'go-native'] })
  assert.deepEqual(records, [{ id: 'go-native', embedding: [0, 1], content: 'go–Go', metadata: { kind: 'note' } }])
  const legacy = await provider.fetch({ collection: 'notes', ids: ['go-legacy'] })
  assert.deepEqual(legacy, [{ id: 'go-legacy', embedding: [0, 1], content: 'go–legacy', metadata: undefined }])
  await provider.delete({ collection: 'notes', ids: ['go-native'] })
  assert.deepEqual(await provider.fetch({ collection: 'notes', ids: ['go-native'] }), [])
  await provider.deleteCollection('notes')
  assert.deepEqual(await provider.listCollections(), ['zeta'])
}
`
