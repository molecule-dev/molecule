package postgres

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestPublishedTypeScriptPostgreSQLSearchBidirectionalLive(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_POSTGRES_SEARCH_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published TypeScript PostgreSQL search provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned TypeScript fixture")
	}
	ctx, dsn := t.Context(), dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(ctx, dsn)
	if err != nil {
		t.Fatal("could not open the isolated PostgreSQL search database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	const index, prefix = "go-reference", "go_reference_"
	provider, err := New(Config{Pool: pool, Prefix: prefix})
	if err != nil {
		t.Fatal("could not construct the live Go search provider")
	}
	const program = `
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir, prefix, index, phase] = process.argv.slice(1);
const load = name => import(pathToFileURL(join(dir,'node_modules','@molecule',name,'dist','index.js')));
const { setPool } = await load('api-database');
const { createPool } = await load('api-database-postgresql');
const { createProvider } = await load('api-search-postgres');
const pool = createPool({connectionString: process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
const search = createProvider({tablePrefix: prefix, useGinIndex: false});
try {
  if (phase === 'seed') {
    await search.createIndex(index, {fields:{rating:'number'}});
    assert.deepEqual(await search.bulkIndex(index, [
      {id:'go-reference-first',document:{title:'Harvest harbor',active:true,rating:12}},
      {id:'go-reference-second',document:{title:'Historic harbor',active:true,rating:2}},
    ]), {indexed:2,failed:0,errors:{}});
  } else {
    assert.deepEqual(await search.getDocument(index, 'go-native'), {title:'<b>Hidden harbor</b>',active:true,rating:9});
    const results = await search.search(index, {text:'harbor',highlight:true,filters:{active:'true'},sort:[{field:'rating',direction:'asc'}]});
    assert.equal(results.total, 3);
    assert.deepEqual(results.hits.map(hit => hit.id), ['go-reference-second','go-native','go-reference-first']);
    assert.match(results.hits[1].highlights._content[0], /<em>harbor<\/em>/);
    assert.doesNotMatch(results.hits[1].highlights._content[0], /<b>/);
    await search.delete(index, 'go-reference-first');
  }
} finally { await pool.end(); }
`
	run := func(phase string) {
		t.Helper()
		controlled, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		command := exec.CommandContext(controlled, "node", "--input-type=module", "--eval", program, reference, prefix, index, phase)
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
		if err := command.Run(); err != nil {
			t.Fatalf("published TypeScript PostgreSQL search phase %q failed: %v", phase, err)
		}
	}
	run("seed")
	query := search.Query{Text: "harbor", Filters: map[string]any{"active": true}, Sort: []search.Sort{{Field: "rating"}}, Highlight: true}
	result, err := provider.Search(ctx, index, query)
	if err != nil || result.Total != 2 || len(result.Hits) != 2 || result.Hits[0].ID != "go-reference-second" ||
		!strings.Contains(strings.Join(result.Hits[0].Highlights["_content"], ""), "<em>harbor</em>") {
		t.Fatal("Go did not inherit the TypeScript index, typed sort and highlights")
	}
	doc := search.Document{ID: "go-native", Fields: map[string]any{"title": "<b>Hidden harbor</b>", "active": true, "rating": 9}}
	if err := provider.Index(ctx, index, doc); err != nil {
		t.Fatal("Go could not write to the unchanged TypeScript provider's PostgreSQL index")
	}
	run("verify")
	if record, err := provider.Get(ctx, index, "go-reference-first"); err != nil || record != nil {
		t.Fatal("Go did not observe the TypeScript provider's document deletion")
	}
}
