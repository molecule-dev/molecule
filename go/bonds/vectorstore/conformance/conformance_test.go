package conformance_test

import (
	"context"
	"errors"
	"math"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/vectorstore/memory"
	"github.com/molecule-dev/molecule/go/bonds/vectorstore/pgvector"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestMemoryContract(t *testing.T) {
	store := &memory.Provider{}
	contract(t, store, 0.5)
	if names, err := (&memory.Provider{}).Collections(t.Context()); err != nil || len(names) != 0 {
		t.Fatal("memory provider shared state across application instances")
	}
}

func TestPGVectorLive(t *testing.T) {
	url := dbtest.PostgreSQLURL(t)
	config := pgvector.Config{URL: url, Prefix: "go-vector-"}
	store, err := pgvector.Open(t.Context(), config)
	if err != nil {
		t.Fatal("open pgvector test store failed")
	}
	defer store.Close()
	contract(t, store, 0)

	second, err := pgvector.Open(t.Context(), config)
	if err != nil {
		t.Fatal("open second pgvector pool failed")
	}
	defer second.Close()
	var wg sync.WaitGroup
	for _, provider := range []*pgvector.Provider{store, second} {
		wg.Go(func() {
			if err := provider.Create(t.Context(), vectorstore.Collection{Name: "go-concurrent", Dimension: 2}); err != nil {
				t.Errorf("concurrent idempotent create failed: %v", err)
			}
		})
	}
	wg.Wait()
	if err := store.Upsert(t.Context(), "go-concurrent", []vectorstore.Record{{ID: "go-durable", Embedding: []float64{1, 0}}}); err != nil {
		t.Fatalf("write before pool restart: %v", err)
	}
	if rows, err := second.Fetch(t.Context(), "go-concurrent", []string{"go-durable"}); err != nil || len(rows) != 1 {
		t.Fatalf("separate pool could not read persistent vectors: %v", err)
	}
}

func contract(t *testing.T, store vectorstore.Provider, orthogonalCosine float64) {
	t.Helper()
	ctx := t.Context()
	name := `go-collection".with-special-fields`
	other := strings.ReplaceAll(name, `"`, `_`)
	collection := vectorstore.Collection{Name: name, Dimension: 2}
	must(t, store.Create(ctx, collection))
	must(t, store.Create(ctx, collection))
	must(t, store.Create(ctx, vectorstore.Collection{Name: other, Dimension: 3}))
	if err := store.Create(ctx, vectorstore.Collection{Name: name, Dimension: 3}); !errors.Is(err, vectorstore.ErrDimension) {
		t.Fatalf("dimension conflict: %v", err)
	}
	if names, err := store.Collections(ctx); err != nil || len(names) != 2 || !slices.Contains(names, name) || !slices.Contains(names, other) {
		t.Fatalf("logical collection names changed or collided: %v %v", names, err)
	}
	content := "go-vector content"
	first := vectorstore.Record{ID: "go-first", Embedding: []float64{1, 0}, Content: &content, Metadata: map[string]any{
		`group.key"`: "go-public", "value": 10, "nested": map[string]any{"go-shared": true},
	}}
	second := vectorstore.Record{ID: "go-second", Embedding: []float64{0, 1}, Metadata: map[string]any{"value": "go-text", `group.key"`: "go-private"}}
	third := vectorstore.Record{ID: "go-third", Embedding: []float64{-1, 0}}
	must(t, store.Upsert(ctx, name, []vectorstore.Record{first, second, third}))
	first.Embedding[0] = 9
	first.Metadata["nested"].(map[string]any)["go-shared"] = false
	content = "go-mutated"
	fetched, err := store.Fetch(ctx, name, []string{"go-unknown", "go-first"})
	if err != nil || len(fetched) != 1 || fetched[0].Embedding[0] != 1 || fetched[0].Content == nil || *fetched[0].Content != "go-vector content" ||
		fetched[0].Metadata["nested"].(map[string]any)["go-shared"] != true {
		t.Fatalf("record values changed during snapshot or retrieval: %+v %v", fetched, err)
	}
	failedWrite := []vectorstore.Record{{ID: "go-atomic", Embedding: []float64{1, 0}}, {ID: "go-invalid", Embedding: []float64{1}}}
	if err = store.Upsert(ctx, name, failedWrite); !errors.Is(err, vectorstore.ErrDimension) {
		t.Fatalf("invalid batch error: %v", err)
	}
	if rows, err := store.Fetch(ctx, name, []string{"go-atomic"}); err != nil || len(rows) != 0 {
		t.Fatalf("invalid batch changed persisted vectors: %v", err)
	}
	query := vectorstore.Query{Collection: name, Embedding: []float64{1, 0}, TopK: 2}
	results, err := store.Query(ctx, query)
	if err != nil || len(results) != 2 || results[0].Record.ID != "go-first" || results[0].Score != 1 || math.Abs(results[1].Score-orthogonalCosine) > 1e-8 {
		t.Fatalf("unexpected cosine ranking: %+v %v", results, err)
	}
	query.Filters = []vectorstore.Filter{{Field: `group.key"`, Operator: "in", Value: []string{"go-public", "go-other"}}, {Field: "value", Operator: "gte", Value: 7}}
	results, err = store.Query(ctx, query)
	if err != nil || len(results) != 1 || results[0].Record.ID != "go-first" {
		t.Fatalf("metadata intersection returned unexpected records: %+v %v", results, err)
	}
	query.Filters = []vectorstore.Filter{{Field: "value", Operator: "gt", Value: 7}}
	results, err = store.Query(ctx, query)
	if err != nil || len(results) != 1 || results[0].Record.ID != "go-first" {
		t.Fatalf("numeric filtering matched nonnumeric metadata: %+v %v", results, err)
	}
	query.Filters = []vectorstore.Filter{{Field: `group.key"`, Operator: "ne", Value: "go-public"}}
	results, err = store.Query(ctx, query)
	if err != nil || len(results) != 1 || results[0].Record.ID != "go-second" {
		t.Fatalf("inequality matched missing metadata: %+v %v", results, err)
	}
	query.Filters = []vectorstore.Filter{{Field: "value", Operator: "unknown", Value: 7}}
	if _, err = store.Query(ctx, query); !errors.Is(err, vectorstore.ErrInvalidFilter) {
		t.Fatalf("unsupported filter widened the query: %v", err)
	}
	query.Filters = nil
	threshold := 0.9
	query.MinScore = &threshold
	if results, err = store.Query(ctx, query); err != nil || len(results) != 1 || results[0].Record.ID != "go-first" {
		t.Fatalf("score threshold was ignored: %+v %v", results, err)
	}
	for metric, score := range map[vectorstore.Metric]float64{vectorstore.Euclidean: 0.5, vectorstore.InnerProduct: 2} {
		metricName := "go-" + string(metric)
		must(t, store.Create(ctx, vectorstore.Collection{Name: metricName, Dimension: 2, Metric: metric}))
		must(t, store.Upsert(ctx, metricName, []vectorstore.Record{{ID: "go-score", Embedding: []float64{2, 0}}}))
		results, err := store.Query(ctx, vectorstore.Query{Collection: metricName, Embedding: []float64{1, 0}})
		if err != nil || len(results) != 1 || results[0].Score != score {
			t.Errorf("%s score: %+v %v", metric, results, err)
		}
	}
	must(t, store.Delete(ctx, name, []string{"go-first", "go-missing"}))
	if rows, err := store.Fetch(ctx, name, []string{"go-first"}); err != nil || len(rows) != 0 {
		t.Fatalf("deleted vectors returned: %+v %v", rows, err)
	}
	must(t, store.DeleteCollection(ctx, name))
	must(t, store.DeleteCollection(ctx, name))
	if _, err := store.Query(ctx, query); !errors.Is(err, vectorstore.ErrMissingCollection) {
		t.Fatalf("query on deleted collection: %v", err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := store.Collections(cancelled); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled list should stop: %v", err)
	}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
