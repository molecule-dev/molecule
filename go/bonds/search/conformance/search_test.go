package conformance_test

import (
	"context"
	"crypto/rand"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/search/meilisearch"
	"github.com/molecule-dev/molecule/go/bonds/search/typesense"
	"github.com/molecule-dev/molecule/go/core/search"
)

func TestMeilisearchLive(t *testing.T) {
	address := os.Getenv("MEILISEARCH_URL")
	key := os.Getenv("MEILISEARCH_API_KEY")
	if address == "" || key == "" {
		t.Skip("set the Meilisearch service bindings for live contract checks")
	}
	p, err := meilisearch.New(meilisearch.Config{URL: address, APIKey: key, Prefix: "go-search-", TaskTimeout: 40 * time.Second})
	if err != nil {
		t.Fatal("could not initialize Meilisearch provider")
	}
	if err = p.Ping(t.Context()); err != nil {
		t.Fatal("Meilisearch is unreachable")
	}
	exercise(t, p)
}

func TestTypesenseLive(t *testing.T) {
	host, key := os.Getenv("TYPESENSE_HOST"), os.Getenv("TYPESENSE_API_KEY")
	if host == "" || key == "" {
		t.Skip("set the Typesense service bindings for live contract checks")
	}
	port, protocol := os.Getenv("TYPESENSE_PORT"), os.Getenv("TYPESENSE_PROTOCOL")
	if port == "" {
		port = "8108"
	}
	if protocol == "" {
		protocol = "http"
	}
	address := protocol + "://" + net.JoinHostPort(host, port)
	p, err := typesense.New(typesense.Config{URL: address, APIKey: key, Prefix: "go-search-"})
	if err != nil {
		t.Fatal("could not initialize Typesense provider")
	}
	if err = p.Ping(t.Context()); err != nil {
		t.Fatal("Typesense is unreachable")
	}
	exercise(t, p)
}

func exercise(t *testing.T, p search.Provider) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	name := "contract-" + strings.ToLower(rand.Text())
	schema := search.Schema{
		Fields:     map[string]search.FieldType{"title": search.Text, "category": search.Keyword, "rank": search.Number},
		Searchable: []string{"title"}, Filterable: []string{"category"}, Sortable: []string{"rank"},
	}
	if err := p.CreateIndex(ctx, name, schema); err != nil {
		t.Fatalf("isolated search index creation failed: %v", err)
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		if err := p.DeleteIndex(cleanup, name); err != nil {
			t.Error("could not remove isolated search fixture")
		}
	}()
	first := search.Document{ID: "go-first", Fields: map[string]any{"title": "Go Alpha", "category": "go news (retail)", "rank": 1}}
	second := search.Document{ID: "go-second", Fields: map[string]any{"title": "Go Beta", "category": "go news (retail)", "rank": 2}}
	third := search.Document{ID: "go-third", Fields: map[string]any{"title": "Go Gamma", "category": "go other", "rank": 3}}
	if err := p.Index(ctx, name, first); err != nil {
		t.Fatalf("single document indexing failed: %v", err)
	}
	bulk, err := p.BulkIndex(ctx, name, []search.Document{second, third})
	if err != nil || bulk.Indexed != 2 || bulk.Failed != 0 {
		t.Fatalf("bulk indexing acknowledged %d documents and reported %d failures: %v", bulk.Indexed, bulk.Failed, err)
	}
	if err = p.Delete(ctx, name, ""); err == nil {
		t.Fatal("unsafe empty document delete accepted")
	}
	browse, err := p.Search(ctx, name, search.Query{Text: "   ", PerPage: 1, Page: 2, Sort: []search.Sort{{Field: "rank"}}})
	if err != nil || browse.Total != 3 || len(browse.Hits) != 1 || browse.Hits[0].ID != second.ID {
		t.Fatalf("browse mode failed to page sorted documents: %v (total %d)", err, browse.Total)
	}
	filtered, err := p.Search(ctx, name, search.Query{Text: "", Filters: map[string]any{"category": "go news (retail)"}, Facets: []string{"category"}})
	if err != nil || filtered.Total != 2 || len(filtered.Facets["category"]) != 1 || filtered.Facets["category"][0].Count != 2 {
		t.Fatalf("filter or facet count changed: %v (total %d)", err, filtered.Total)
	}
	matched, err := p.Search(ctx, name, search.Query{Text: "alpha", Highlight: true})
	if err != nil || len(matched.Hits) != 1 || matched.Hits[0].ID != first.ID ||
		matched.Hits[0].Score <= 0 || len(matched.Hits[0].Highlights["title"]) != 1 {
		t.Fatalf("text, rank, or highlight was omitted: %v", err)
	}
	suggestions, err := p.Suggest(ctx, name, "Alp", search.SuggestOptions{Limit: 2, Fields: []string{"title"}})
	if err != nil || len(suggestions) == 0 || suggestions[0].Text != "Go Alpha" {
		t.Fatalf("suggestion did not honor requested field: %v", err)
	}
	doc, err := p.Get(ctx, name, first.ID)
	if err != nil || doc["title"] != "Go Alpha" || doc["id"] != nil {
		t.Fatalf("read document lost public fields: %v", err)
	}
	if err = p.Delete(ctx, name, first.ID); err != nil {
		t.Fatalf("document removal failed: %v", err)
	}
	if doc, err = p.Get(ctx, name, first.ID); err != nil || doc != nil {
		t.Fatal("deleted document remained readable")
	}
}
