package memory

import (
	"encoding/json"
	"math"
	"slices"
	"testing"

	"github.com/molecule-dev/molecule/go/core/vectorstore"
)

func TestMemoryVectorOrderingAndFiniteScores(t *testing.T) {
	const name = "go-memory-vector-order"
	var provider Provider
	ctx := t.Context()
	for _, title := range []string{name, "go-\U00010000", "go-\uE000"} {
		if err := provider.Create(ctx, vectorstore.Collection{Name: title, Dimension: 2}); err != nil {
			t.Fatal(err)
		}
	}
	if names, err := provider.Collections(ctx); err != nil || !slices.Equal(names, []string{name, "go-\U00010000", "go-\uE000"}) {
		t.Fatal("collection names do not use the public UTF-16 order")
	}
	for _, item := range []vectorstore.Record{
		{ID: "go-z", Embedding: []float64{math.MaxFloat64, 0}},
		{ID: "go-a", Embedding: []float64{math.SmallestNonzeroFloat64, 0}},
		{ID: "go-zero", Embedding: []float64{0, 0}},
	} {
		if err := provider.Upsert(ctx, name, []vectorstore.Record{item}); err != nil {
			t.Fatal(err)
		}
	}
	if err := provider.Upsert(ctx, name, []vectorstore.Record{{ID: "go-z", Embedding: []float64{1, 0}}}); err != nil {
		t.Fatal(err)
	}
	query := vectorstore.Query{Collection: name, Embedding: []float64{math.MaxFloat64, 0}}
	rows, err := provider.Query(ctx, query)
	if err != nil || len(rows) != 3 || rows[0].Record.ID != "go-z" || rows[1].Record.ID != "go-a" || rows[0].Score != 1 || rows[1].Score != 1 || rows[2].Score != 0.5 {
		t.Fatalf("tied insertion order or finite cosine scoring changed: %v", err)
	}
	if _, err := json.Marshal(rows); err != nil {
		t.Fatal("finite vectors produced a score that breaks JSON")
	}
	query.TopKSet = true
	if rows, err := provider.Query(ctx, query); err != nil || rows == nil || len(rows) != 0 {
		t.Fatal("an explicit zero topK did not produce an empty result")
	}
	if err := provider.Delete(ctx, name, []string{"go-z"}); err != nil {
		t.Fatal(err)
	}
	if err := provider.Upsert(ctx, name, []vectorstore.Record{{ID: "go-z", Embedding: []float64{1, 0}}}); err != nil {
		t.Fatal(err)
	}
	query.TopK = 2
	if rows, err := provider.Query(ctx, query); err != nil || len(rows) != 2 || rows[0].Record.ID != "go-a" || rows[1].Record.ID != "go-z" {
		t.Fatal("reinserted vectors did not move to the end of the tie group")
	}
	query.TopK = -1
	if _, err := provider.Query(ctx, query); err == nil {
		t.Fatal("an invalid negative limit expanded the result set")
	}
	const overflow = "go-memory-overflow"
	if err := provider.Create(ctx, vectorstore.Collection{Name: overflow, Dimension: 1, Metric: vectorstore.InnerProduct}); err != nil {
		t.Fatal(err)
	}
	if err := provider.Upsert(ctx, overflow, []vectorstore.Record{{ID: "go-high", Embedding: []float64{math.MaxFloat64}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Query(ctx, vectorstore.Query{Collection: overflow, Embedding: []float64{2}}); err == nil {
		t.Fatal("an unrepresentable inner-product score was returned to callers")
	}
}
