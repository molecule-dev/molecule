package postgres

import (
	"math"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestPostgreSQLRankedSearchAndLegacyIndex(t *testing.T) {
	ctx := t.Context()
	url := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(ctx, url)
	if err != nil {
		t.Fatal("could not open isolated PostgreSQL search database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if _, err := pool.Exec(ctx, `CREATE TABLE go_search_schema_meta (table_name TEXT PRIMARY KEY, fields JSONB NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `CREATE TABLE go_search_go_catalog (id TEXT PRIMARY KEY, document JSONB NOT NULL, search_vector TSVECTOR)`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO go_search_schema_meta VALUES ('go_search_go_catalog', '{"rating":"number"}')`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO go_search_go_catalog VALUES
		('go-legacy', '{"title":"Ships and harbors", "rating":100}', to_tsvector('english','Ships and harbors'))`); err != nil {
		t.Fatal(err)
	}
	provider, err := New(Config{Pool: pool, Prefix: "go_search_"})
	if err != nil {
		t.Fatal(err)
	}
	const index = "go-catalog"
	if record, err := provider.Get(ctx, index, "go-legacy"); err != nil || record["title"] != "Ships and harbors" {
		t.Fatalf("legacy PostgreSQL metadata or documents were unreadable: %v", err)
	}
	if err := provider.CreateIndex(ctx, index, search.Schema{Fields: map[string]search.FieldType{"rating": search.Number, "published": search.Date}}); err != nil {
		t.Fatal(err)
	}
	if err := provider.CreateIndex(ctx, "go_catalog", search.Schema{}); err == nil {
		t.Fatal("two logical PostgreSQL indexes could share a physical table")
	}
	if err := provider.DeleteIndex(ctx, "go_catalog"); err == nil {
		t.Fatal("the colliding logical index name could delete the real index")
	}
	documents := []search.Document{
		{ID: "go-first", Fields: map[string]any{"title": "<b>Shipping routes</b>", "rating": 15, "category.dot": "go-routes", "active": true, "published": "2026-12-07T10:00:00+02:00"}},
		{ID: "go-second", Fields: map[string]any{"title": "Shipbuilding catalog", "rating": 2, "category.dot": "go-industry", "active": true, "published": "2026-12-08T10:00:00Z"}},
		{ID: "go-third", Fields: map[string]any{"title": "Garden paths", "tags": []string{"Outdoors", "Activity"}, "rating": 3, "category.dot": "go-garden", "active": false}},
		{ID: "go-bad", Fields: map[string]any{"title": math.NaN()}},
	}
	bulk, err := provider.BulkIndex(ctx, index, documents)
	if err != nil || bulk.Indexed != 3 || bulk.Failed != 1 || len(bulk.Errors) != 1 || bulk.Errors["go-bad"] == "" {
		t.Fatalf("batch did not expose invalid PostgreSQL fixture while indexing valid documents: %+v %v", bulk, err)
	}
	result, err := provider.Search(ctx, index, search.Query{Text: "ship", Filters: map[string]any{"active": true}, Facets: []string{"category.dot", "active"},
		Sort: []search.Sort{{Field: "rating"}}, Page: 1, PerPage: 1, Highlight: true})
	if err != nil || result.Total != 2 || len(result.Hits) != 1 || result.Hits[0].ID != "go-second" ||
		len(result.Facets["category.dot"]) != 2 || len(result.Facets["active"]) != 1 || result.Facets["active"][0].Value != "true" {
		t.Fatalf("PostgreSQL prefix filtering, numeric sort, facets or total failed: %+v %v", result, err)
	}
	count, err := provider.Search(ctx, index, search.Query{Text: "ship", CountOnly: true, Filters: map[string]any{"active": true}, Facets: []string{"active"}})
	if err != nil || count.Total != 2 || count.PerPage != 0 || len(count.Hits) != 0 || len(count.Facets["active"]) != 1 {
		t.Fatalf("explicit count-only PostgreSQL search did not retain totals and facets: %v", err)
	}
	first, err := provider.Search(ctx, index, search.Query{Text: "shipping routes", Highlight: true, Fields: []string{"title"}})
	if err != nil || first.Total != 1 || len(first.Hits) != 1 || first.Hits[0].ID != "go-first" || len(first.Hits[0].Document) != 1 ||
		len(first.Hits[0].Highlights["_content"]) != 1 || !strings.Contains(first.Hits[0].Highlights["_content"][0], "<em>Shipping</em> <em>routes</em>") ||
		strings.Contains(first.Hits[0].Highlights["_content"][0], "<b>") {
		t.Fatalf("PostgreSQL document projection, safe source markup or highlighting failed: %+v %v", first, err)
	}
	if punctuated, err := provider.Search(ctx, index, search.Query{Text: "'()!"}); err != nil || punctuated.Total != 0 {
		t.Fatalf("punctuation-only search did not decline safely: %v", err)
	}
	if labels, err := provider.Suggest(ctx, index, "act", search.SuggestOptions{Fields: []string{"title"}, Limit: 1}); err != nil || len(labels) != 1 || labels[0].Text != "Garden paths" {
		t.Fatalf("suggestion did not use array text and requested title: %+v %v", labels, err)
	}
	if empty, err := provider.Suggest(ctx, index, " ", search.SuggestOptions{}); err != nil || len(empty) != 0 {
		t.Fatal("empty typeahead returned documents")
	}
	changed := documents[0]
	changed.Fields = map[string]any{"title": "New recipe"}
	if err := provider.Index(ctx, index, changed); err != nil {
		t.Fatal(err)
	}
	if old, err := provider.Search(ctx, index, search.Query{Text: "routes"}); err != nil || old.Total != 0 {
		t.Fatal("upserts left an old tsvector match")
	}
	if err := provider.Delete(ctx, index, "go-first"); err != nil {
		t.Fatal(err)
	}
	if record, err := provider.Get(ctx, index, "go-first"); err != nil || record != nil {
		t.Fatal("document deletion did not remove its stored payload")
	}
	if err := provider.DeleteIndex(ctx, index); err != nil {
		t.Fatal(err)
	}
	if err := provider.CreateIndex(ctx, index, search.Schema{}); err != nil {
		t.Fatal(err)
	}
	if empty, err := provider.Search(ctx, index, search.Query{}); err != nil || empty.Total != 0 {
		t.Fatal("recreated PostgreSQL index retained deleted data")
	}
}
