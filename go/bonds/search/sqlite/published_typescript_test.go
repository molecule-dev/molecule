package sqlite

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	dbsqlite "github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/search"
)

func TestPublishedTypeScriptSQLiteSearchBidirectionalLive(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_SQLITE_SEARCH_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published TypeScript SQLite search provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned TypeScript fixture")
	}
	ctx := t.Context()
	database := filepath.Join(t.TempDir(), "go-sqlite-search.sqlite")
	pool, err := dbsqlite.Open(ctx, database)
	if err != nil {
		t.Fatal("could not open the isolated SQLite search database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	provider, err := New(pool)
	if err != nil {
		t.Fatal("could not construct the live Go search provider")
	}
	const index = "go-search-ö-🌱"
	if err := provider.CreateIndex(ctx, index, search.Schema{Searchable: []string{"title"}}); err != nil {
		t.Fatal("could not initialize the Go index")
	}
	if err := provider.Index(ctx, index, search.Document{ID: "go-native", Fields: map[string]any{
		"title": "Native harbor", "notes": "native pier", "rating": 10,
	}}); err != nil {
		t.Fatal("could not seed the SQLite index from Go")
	}
	const program = `
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
const [dir, filename, index, phase] = process.argv.slice(1);
const load = name => import(pathToFileURL(join(dir,'node_modules','@molecule',name,'dist','index.js')));
const { setPool } = await load('api-database');
const { createProvider } = await load('api-search-sqlite');
const database = new DatabaseSync(filename);
try {
  const query = async (sql, values = []) => {
    const statement = database.prepare(sql);
    if (statement.columns().length > 0) {
      const rows = statement.all(...values);
      return { rows, rowCount: rows.length };
    }
    return {rows:[], rowCount: Number(statement.run(...values).changes)};
  };
  setPool({query, transaction: async () => {
    database.exec('BEGIN IMMEDIATE');
    return {query, commit: async () => database.exec('COMMIT'), rollback: async () => database.exec('ROLLBACK')};
  }});
  const search = createProvider();
  if (phase === 'edit') {
    await search.createIndex(index, {fields:{}, searchableFields:['notes']});
    assert.equal((await search.getDocument(index,'go-native')).title, 'Native harbor');
    await search.index(index,'go-reference',{title:'Reference harbor', notes:'reference pier', rating:2});
    const result = await search.search(index,{text:'harbor',highlight:true,sort:[{field:'rating',direction:'asc'}]});
    assert.deepEqual(result.hits.map(hit => hit.id), ['go-reference','go-native']);
    assert.match(Object.values(result.hits[0].highlights).flat().join(' '), /<em>harbor<\/em>/);
    assert.equal((await search.search(index,{text:'pier'})).total, 0);
  } else {
    await search.deleteIndex(index);
  }
} finally { database.close(); }
`
	run := func(phase string) {
		t.Helper()
		controlled, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		command := exec.CommandContext(controlled, "node", "--input-type=module", "--eval", program, reference, database, index, phase)
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		if err := command.Run(); err != nil {
			t.Fatalf("published TypeScript SQLite search phase %q failed: %v", phase, err)
		}
	}
	run("edit")
	result, err := provider.Search(ctx, index, search.Query{Text: "harbor", Filters: map[string]any{"rating": 2}, Highlight: true})
	if err != nil || result.Total != 1 || len(result.Hits) != 1 || result.Hits[0].ID != "go-reference" ||
		!strings.Contains(strings.Join(result.Hits[0].Highlights["_content"], ""), "<em>harbor</em>") {
		t.Fatal("native SQLite did not observe the published provider's source row and FTS triggers")
	}
	run("drop")
	if err := provider.CreateIndex(ctx, index, search.Schema{Searchable: []string{"notes"}}); err != nil {
		t.Fatal("could not recreate the provider's dropped index")
	}
	if err := provider.Index(ctx, index, search.Document{ID: "go-recreated", Fields: map[string]any{
		"title": "Title marker", "notes": "Recreated harbor",
	}}); err != nil {
		t.Fatal("could not index a document after a cross-runtime drop")
	}
	result, err = provider.Search(ctx, index, search.Query{Text: "harbor"})
	if err != nil || result.Total != 1 || len(result.Hits) != 1 || result.Hits[0].ID != "go-recreated" {
		t.Fatal("the recreated SQLite index reused stale Go schema metadata")
	}
}
