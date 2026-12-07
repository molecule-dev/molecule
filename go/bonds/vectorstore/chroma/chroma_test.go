package chroma_test

import (
	"context"
	"crypto/rand"
	"errors"
	"math"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/vectorstore/chroma"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
)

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
	if names, err := p.Collections(ctx); err != nil || !slices.Equal(names, []string{name}) {
		t.Fatal("namespace listing exposed other collections or missed the fixture")
	}
	content := "go stored content"
	if err = p.Upsert(ctx, name, []vectorstore.Record{
		{ID: "go-a", Embedding: []float64{1, 0, 0}, Metadata: map[string]any{"kind": "go-public", "number": 1}, Content: &content},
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
		!slices.Equal(fetched[0].Embedding, []float64{1, 0, 0}) || fetched[0].Metadata["_content"] != nil {
		t.Fatalf("fetch lost vector data or leaked reserved metadata: %v", err)
	}
	minimum := 0.8
	results, err := p.Query(ctx, vectorstore.Query{
		Collection: name, Embedding: []float64{1, 0, 0}, TopK: 3, MinScore: &minimum,
		Filters: []vectorstore.Filter{{Field: "kind", Operator: "eq", Value: "go-public"}},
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
