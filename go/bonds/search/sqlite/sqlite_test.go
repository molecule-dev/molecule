package sqlite

import (
	"math"
	"path/filepath"
	"strings"
	"testing"

	dbsqlite "github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/search"
)

func TestSQLiteFTS5SearchAndPersistence(t *testing.T) {
	ctx := t.Context()
	filename := filepath.Join(t.TempDir(), "go-search.sqlite")
	pool, err := dbsqlite.Open(ctx, filename)
	if err != nil {
		t.Fatal("could not open isolated SQLite search database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	provider, err := New(pool)
	if err != nil {
		t.Fatal(err)
	}
	const index = "go-Catalog Café😀"
	namespaced, err := names(index)
	borrowing, _ := names(strings.ToLower(index))
	if err != nil || namespaced.docs == borrowing.docs || !strings.HasSuffix(namespaced.docs, "3dd800de") {
		t.Fatal("SQLite search index names did not preserve UTF-16 and case")
	}
	if err := provider.CreateIndex(ctx, index, search.Schema{Searchable: []string{"title", "tags"}}); err != nil {
		t.Fatal(err)
	}
	documents := []search.Document{
		{ID: "go-first", Fields: map[string]any{"title": "<b>Café roast</b>", "tags": []string{"Kitchen", "Quiet", "Café"}, "type.dot": "go-beverage", "rating": 10, "available": true}},
		{ID: "go-second", Fields: map[string]any{"title": "Cafeteria guide", "tags": []string{"Kitchen"}, "type.dot": "go-guide", "rating": 2, "available": true}},
		{ID: "go-third", Fields: map[string]any{"title": "Garden map", "tags": []string{"Outdoors"}, "private": "Cafeteria", "type.dot": "go-guide", "rating": 30, "available": false}},
		{ID: "go-invalid", Fields: map[string]any{"title": math.Inf(1)}},
	}
	bulk, err := provider.BulkIndex(ctx, index, documents)
	if err != nil || bulk.Indexed != 3 || bulk.Failed != 1 || len(bulk.Errors) != 1 || bulk.Errors["go-invalid"] == "" {
		t.Fatalf("SQLite FTS bulk import failed: %+v %v", bulk, err)
	}
	filtered, err := provider.Search(ctx, index, search.Query{Text: "caf", Filters: map[string]any{"available": true},
		Facets: []string{"type.dot", "available", "type.dot"}, Sort: []search.Sort{{Field: "rating"}},
		Page: 1, PerPage: 1, Highlight: true})
	if err != nil || filtered.Total != 2 || len(filtered.Hits) != 1 || filtered.Hits[0].ID != "go-second" ||
		len(filtered.Facets["type.dot"]) != 2 || len(filtered.Facets["available"]) != 1 || filtered.Facets["available"][0].Value != "true" {
		t.Fatalf("prefix search did not preserve bound JSON types, numeric sort, page total and facets: %+v %v", filtered, err)
	}
	count, err := provider.Search(ctx, index, search.Query{Text: "caf", CountOnly: true, Facets: []string{"available"}})
	if err != nil || count.Total != 2 || count.PerPage != 0 || len(count.Hits) != 0 || len(count.Facets["available"]) != 1 {
		t.Fatalf("explicit count-only SQLite search did not retain totals and facets: %v", err)
	}
	ctxResult, err := provider.Search(ctx, index, search.Query{Text: "café roast", Highlight: true, Filters: map[string]any{"type.dot": "go-beverage"}})
	if err != nil || ctxResult.Total != 1 || len(ctxResult.Hits) != 1 || ctxResult.Hits[0].ID != "go-first" ||
		!strings.Contains(ctxResult.Hits[0].Highlights["_content"][0], "&lt;b&gt;<em>Café</em> <em>roast</em>&lt;/b&gt;") {
		t.Fatalf("search did not escape original markup or highlight terms: %+v %v", ctxResult, err)
	}
	suggestions, err := provider.Suggest(ctx, index, "qui", search.SuggestOptions{Fields: []string{"title"}})
	if err != nil || len(suggestions) != 1 || suggestions[0].Text != "<b>Café roast</b>" {
		t.Fatalf("suggestion did not select the requested display field: %+v %v", suggestions, err)
	}
	if result, err := provider.Search(ctx, index, search.Query{Text: "'()!"}); err != nil || result.Total != 0 {
		t.Fatal("punctuation-only query did not return an empty search")
	}
	if result, err := provider.Search(ctx, index, search.Query{Text: "\ufeff\u00a0\u2028"}); err != nil || result.Total != 3 {
		t.Fatal("JavaScript whitespace did not trigger SQLite browse mode")
	}
	if result, err := provider.Search(ctx, index, search.Query{Text: "\u0085"}); err != nil || result.Total != 0 {
		t.Fatal("a character outside JavaScript whitespace triggered SQLite browse mode")
	}
	if suggestions, err := provider.Suggest(ctx, "go-missing-index", "\ufeff", search.SuggestOptions{}); err != nil || len(suggestions) != 0 {
		t.Fatal("an empty JavaScript suggestion query touched its missing index")
	}
	if result, err := provider.Search(ctx, index, search.Query{Fields: []string{"title"}}); err != nil || result.Total != 3 || len(result.Hits[0].Document) != 1 {
		t.Fatalf("browse mode or requested projection changed: %+v %v", result, err)
	}
	if err := pool.Close(); err != nil {
		t.Fatal(err)
	}
	second, err := dbsqlite.Open(ctx, filename)
	if err != nil {
		t.Fatal("could not reopen the SQLite FTS database")
	}
	t.Cleanup(func() { _ = second.Close() })
	reopened, err := New(second)
	if err != nil {
		t.Fatal(err)
	}
	if record, err := reopened.Get(ctx, index, "go-first"); err != nil || record["title"] != "<b>Café roast</b>" {
		t.Fatal("index data did not survive closing and reopening the pool")
	}
	if err := reopened.Index(ctx, index, search.Document{ID: "go-first", Fields: map[string]any{"title": "Updated recipe", "hidden": "Café"}}); err != nil {
		t.Fatal(err)
	}
	if result, err := reopened.Search(ctx, index, search.Query{Text: "roast"}); err != nil || result.Total != 0 {
		t.Fatal("upserting a document left a stale FTS row")
	}
	if result, err := reopened.Search(ctx, index, search.Query{Text: "caf"}); err != nil || result.Total != 1 || result.Hits[0].ID != "go-second" {
		t.Fatal("searchable-field configuration did not persist across pools")
	}
	if err := reopened.BulkDelete(ctx, index, []string{"go-first", "go-second", "go-unknown"}); err != nil {
		t.Fatal(err)
	}
	if result, err := reopened.Search(ctx, index, search.Query{}); err != nil || result.Total != 1 || result.Hits[0].ID != "go-third" {
		t.Fatal("bulk removal left SQLite documents or search matches")
	}
	if err := reopened.DeleteIndex(ctx, index); err != nil {
		t.Fatal(err)
	}
	if err := reopened.CreateIndex(ctx, index, search.Schema{}); err != nil {
		t.Fatal(err)
	}
	if result, err := reopened.Search(ctx, index, search.Query{}); err != nil || result.Total != 0 {
		t.Fatal("recreating an index retained deleted documents")
	}
}

func TestSQLiteFTS5SharedStorageAndNumericFilters(t *testing.T) {
	ctx := t.Context()
	pool, err := dbsqlite.Open(ctx, filepath.Join(t.TempDir(), "go-shared-search.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	provider, err := New(pool)
	if err != nil {
		t.Fatal(err)
	}
	const index = "go-shared"
	table, err := names(index)
	if err != nil {
		t.Fatal(err)
	}
	if err := provider.CreateIndex(ctx, index, search.Schema{Searchable: []string{"title"}}); err != nil {
		t.Fatal(err)
	}
	if err := provider.CreateIndex(ctx, index, search.Schema{Searchable: []string{"hidden"}}); err != nil {
		t.Fatal(err)
	}
	for _, document := range []struct{ id, json string }{
		{"go-number", `{"title":"Orchard", "hidden":"Secret marker", "rating":2.00}`},
		{"go-string", `{"title":"Orchard", "rating":"2"}`},
		{"go-other", `{"title":"Orchard", "rating":3}`},
	} {
		// The TypeScript provider upserts the source row and relies on these triggers.
		_, err := pool.Exec(ctx, "INSERT INTO "+table.docs+" (id, document) VALUES ($1, $2) ON CONFLICT(id) DO UPDATE SET document=excluded.document", document.id, document.json)
		if err != nil {
			t.Fatal(err)
		}
	}
	result, err := provider.Search(ctx, index, search.Query{Text: "orch", Filters: map[string]any{"rating": 2}})
	if err != nil || result.Total != 1 || len(result.Hits) != 1 || result.Hits[0].ID != "go-number" {
		t.Fatalf("legacy equivalent JSON numbers did not match without accepting strings: %+v %v", result, err)
	}
	result, err = provider.Search(ctx, index, search.Query{Text: "secret"})
	if err != nil || result.Total != 0 {
		t.Fatalf("creating an existing index changed its searchable fields: %+v %v", result, err)
	}
	if _, err := pool.Exec(ctx, "UPDATE "+table.docs+" SET document=$1 WHERE id=$2", `{"title":"Forest","rating":2}`, "go-number"); err != nil {
		t.Fatal(err)
	}
	result, err = provider.Search(ctx, index, search.Query{Text: "forest"})
	if err != nil || result.Total != 1 || len(result.Hits) != 1 || result.Hits[0].ID != "go-number" {
		t.Fatalf("shared direct write did not refresh the FTS index: %+v %v", result, err)
	}
	if _, err := pool.Exec(ctx, "DELETE FROM "+table.docs+" WHERE id IN (SELECT value FROM json_each($1))", `["go-number","go-other"]`); err != nil {
		t.Fatal(err)
	}
	result, err = provider.Search(ctx, index, search.Query{Text: "forest"})
	if err != nil || result.Total != 0 {
		t.Fatalf("shared bulk delete left an FTS entry: %+v %v", result, err)
	}
	rows, err := pool.Query(ctx, "SELECT count(*) FROM "+table.fts)
	if err != nil || len(rows.Values) != 1 || len(rows.Values[0]) != 1 || rows.Values[0][0] != int64(1) {
		t.Fatal("the source-table delete did not clean up all matching FTS entries")
	}
}
