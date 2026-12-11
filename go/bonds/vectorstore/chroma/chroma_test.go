package chroma_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/vectorstore/chroma"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
)

func TestChromaConfigurationAndMetricFallback(t *testing.T) {
	const key = "go-synthetic-chroma-key"
	const scope = "/api/v2/tenants/go-tenant/databases/go-database/collections/"
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if request.Header.Get("Authorization") != "Bearer "+key {
			http.Error(w, "missing test credential", http.StatusUnauthorized)
			return
		}
		switch request.Method + " " + request.URL.Path {
		case "GET " + scope + "go-records":
			_, _ = w.Write([]byte(`{"id":"go-vector","name":"go-records","metadata":{"_mol_dimension":2}}`))
		case "POST " + scope + "go-vector/query":
			var body struct {
				Count int `json:"n_results"`
			}
			if json.NewDecoder(request.Body).Decode(&body) != nil || body.Count != 10 {
				http.Error(w, "unexpected default query", http.StatusBadRequest)
				return
			}
			_, _ = w.Write([]byte(`{"ids":[["go-row"]],"embeddings":[[[1,0]]],"metadatas":[[null]],"distances":[[1]]}`))
		default:
			http.NotFound(w, request)
		}
	}))
	t.Cleanup(api.Close)
	t.Setenv("CHROMA_URL", api.URL)
	t.Setenv("CHROMA_API_KEY", key)
	config := chroma.Config{Tenant: "go-tenant", Database: "go-database", Prefix: "go-", DefaultMetric: vectorstore.Euclidean}
	p, err := chroma.New(config)
	if err != nil {
		t.Fatal(err)
	}
	query := vectorstore.Query{Collection: "records", Embedding: []float64{0, 0}}
	results, err := p.Query(t.Context(), query)
	if err != nil || len(results) != 1 || results[0].Score != 0.5 || results[0].Record.ID != "go-row" {
		t.Fatalf("default distance metric was ignored: %v", err)
	}
	query.Filters = []vectorstore.Filter{{Field: "$and", Operator: "eq", Value: true}}
	if _, err := p.Query(t.Context(), query); !errors.Is(err, vectorstore.ErrInvalidFilter) {
		t.Fatalf("unexpected invalid filter error: %v", err)
	}
	query.Filters = nil
	query.TopKSet = true
	if results, err := p.Query(t.Context(), query); err != nil || results == nil || len(results) != 0 {
		t.Fatal("explicit zero query did not produce an empty result")
	}
	config.URL = api.URL
	withoutInheritedToken, err := chroma.New(config)
	if err != nil {
		t.Fatal(err)
	}
	query.TopKSet = false
	if _, err := withoutInheritedToken.Query(t.Context(), query); err == nil {
		t.Fatal("an explicit endpoint received the ambient credential")
	}
	config.URL = "http://chroma.example.test"
	config.APIKey = key
	if _, err := chroma.New(config); err == nil || strings.Contains(err.Error(), key) {
		t.Fatal("a plaintext external endpoint accepted or exposed a credential")
	}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), key) || strings.Contains(fmt.Sprintf("%+v %#v", config, config), key) {
		t.Fatal("configuration serialization exposed a credential")
	}
}

func TestChromaLive(t *testing.T) {
	address := os.Getenv("MOLECULE_TEST_CHROMA_URL")
	if address == "" {
		t.Skip("set MOLECULE_TEST_CHROMA_URL for a live Chroma contract test")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	prefix := "go-vector-" + strings.ToLower(rand.Text()) + "-"
	p, err := chroma.New(chroma.Config{URL: address, Prefix: prefix})
	if err != nil {
		t.Fatal("could not initialize Chroma bond")
	}
	if err = p.Ping(ctx); err != nil {
		t.Fatalf("Chroma heartbeat failed: %v", err)
	}
	const name = "conformance"
	fixture := vectorstore.Collection{Name: name, Dimension: 3, Metric: vectorstore.Cosine}
	if err = p.Create(ctx, fixture); err != nil {
		t.Fatalf("Chroma collection creation failed: %v", err)
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := p.DeleteCollection(cleanup, name); err != nil {
			t.Error("could not remove isolated Chroma collection")
		}
	}()
	if err = p.Create(ctx, fixture); err != nil {
		t.Fatal("collection creation was not idempotent")
	}
	fixture.Dimension = 4
	if err = p.Create(ctx, fixture); !errors.Is(err, vectorstore.ErrDimension) {
		t.Fatal("dimension conflict was not rejected")
	}
	fixture.Dimension, fixture.Metric = 3, vectorstore.InnerProduct
	if err = p.Create(ctx, fixture); err != nil {
		t.Fatal("same-dimension creation should preserve the existing metric")
	}
	if names, err := p.Collections(ctx); err != nil || !slices.Equal(names, []string{name}) {
		t.Fatal("namespace listing exposed other collections or missed the fixture")
	}
	content := "go stored content"
	if err = p.Upsert(ctx, name, []vectorstore.Record{
		{ID: "go-a", Embedding: []float64{1, 0, 0}, Metadata: map[string]any{"kind": "go-public", "number": 1, "ignored": map[string]any{"field": true}}, Content: &content},
		{ID: "go-b", Embedding: []float64{0, 1, 0}},
		{ID: "go-c", Embedding: []float64{0, 0, 1}, Metadata: map[string]any{"kind": "go-private"}},
	}); err != nil {
		t.Fatalf("live vector upsert failed: %v", err)
	}
	if err = p.Upsert(ctx, name, []vectorstore.Record{{ID: "go-invalid", Embedding: []float64{1, 2}}}); !errors.Is(err, vectorstore.ErrDimension) {
		t.Fatal("incompatible vector was sent to storage")
	}
	fetched, err := p.Fetch(ctx, name, []string{"go-a", "go-absent"})
	if err != nil || len(fetched) != 1 || fetched[0].ID != "go-a" || fetched[0].Content == nil || *fetched[0].Content != content ||
		!slices.Equal(fetched[0].Embedding, []float64{1, 0, 0}) || fetched[0].Metadata["_content"] != nil || fetched[0].Metadata["ignored"] != nil {
		t.Fatalf("fetch lost vector data or leaked reserved metadata: %v", err)
	}
	minimum := 0.8
	results, err := p.Query(ctx, vectorstore.Query{
		Collection: name, Embedding: []float64{1, 0, 0}, TopK: 3, MinScore: &minimum,
		Filters: []vectorstore.Filter{{Field: "kind", Operator: "in", Value: []string{"go-public", "go-other"}}, {Field: "number", Operator: "gte", Value: 1}},
	})
	if err != nil || len(results) != 1 || results[0].Record.ID != "go-a" || math.Abs(results[0].Score-1) > 0.001 {
		t.Fatalf("similarity search returned wrong filtered result: %v", err)
	}
	if err = p.Delete(ctx, name, []string{"go-a"}); err != nil {
		t.Fatal("could not delete vector")
	}
	if found, err := p.Fetch(ctx, name, []string{"go-a"}); err != nil || len(found) != 0 {
		t.Fatal("deleted vector was still returned")
	}
}

func TestChromaDistanceMetricsLive(t *testing.T) {
	address := os.Getenv("MOLECULE_TEST_CHROMA_URL")
	if address == "" {
		t.Skip("set MOLECULE_TEST_CHROMA_URL for a live Chroma contract test")
	}
	p, err := chroma.New(chroma.Config{URL: address, Prefix: "go-vector-" + strings.ToLower(rand.Text()) + "-", DefaultMetric: vectorstore.Euclidean})
	if err != nil {
		t.Fatal("could not initialize Chroma bond")
	}
	for _, metric := range []struct {
		name      string
		metric    vectorstore.Metric
		embedding []float64
		query     []float64
		score     float64
	}{
		{"euclidean", "", []float64{1, 0}, []float64{0, 0}, 0.5},
		{"inner-product", vectorstore.InnerProduct, []float64{2, 0}, []float64{1, 0}, 1},
	} {
		t.Run(metric.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			if err := p.Create(ctx, vectorstore.Collection{Name: metric.name, Dimension: 2, Metric: metric.metric}); err != nil {
				t.Fatalf("could not create metric collection: %v", err)
			}
			t.Cleanup(func() {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				if err := p.DeleteCollection(ctx, metric.name); err != nil {
					t.Error("could not remove the isolated metric collection")
				}
			})
			if err := p.Upsert(ctx, metric.name, []vectorstore.Record{{ID: "go-result", Embedding: metric.embedding}}); err != nil {
				t.Fatalf("failed to store a metric fixture: %v", err)
			}
			results, err := p.Query(ctx, vectorstore.Query{Collection: metric.name, Embedding: metric.query})
			if err != nil || len(results) != 1 || math.Abs(results[0].Score-metric.score) > 0.001 {
				t.Fatalf("query did not apply the configured metric: %v", err)
			}
		})
	}
}

func TestChromaTypeScriptCollectionLayoutLive(t *testing.T) {
	address := os.Getenv("MOLECULE_TEST_CHROMA_URL")
	if address == "" {
		t.Skip("set MOLECULE_TEST_CHROMA_URL for a live Chroma contract test")
	}
	prefix := "go-ts-vector-" + strings.ToLower(rand.Text()) + "-"
	p, err := chroma.New(chroma.Config{URL: address, Prefix: prefix})
	if err != nil {
		t.Fatal("could not initialize Chroma bond")
	}
	const name = "interop"
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	const collections = "/api/v2/tenants/default_tenant/databases/default_database/collections"
	const metadata = `"metadata":{"_mol_dimension":2,"_mol_metric":"euclidean","hnsw:space":"l2"}`
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(address, "/")+collections,
		strings.NewReader(`{"name":"`+prefix+name+`",`+metadata+`}`))
	if err != nil {
		t.Fatal("could not build a TypeScript-format collection request")
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal("could not create a TypeScript-format collection")
	}
	response.Body.Close()
	if response.StatusCode >= 300 {
		t.Fatalf("could not create TypeScript-format collection: HTTP %d", response.StatusCode)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := p.DeleteCollection(ctx, name); err != nil {
			t.Error("could not remove isolated TypeScript-format collection")
		}
	})
	if err := p.Upsert(ctx, name, []vectorstore.Record{{ID: "go-legacy", Embedding: []float64{1, 0}}}); err != nil {
		t.Fatalf("TypeScript-format collection rejected a Go vector: %v", err)
	}
	results, err := p.Query(ctx, vectorstore.Query{Collection: name, Embedding: []float64{0, 0}})
	if err != nil || len(results) != 1 || results[0].Record.ID != "go-legacy" || math.Abs(results[0].Score-0.5) > 0.001 {
		t.Fatalf("TypeScript-format collection lost its metric or vector: %v", err)
	}
}
