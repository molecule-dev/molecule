package typesense

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestPublishedTypeScriptTypesenseBidirectionalLive(t *testing.T) {
	reference, host, key := os.Getenv("MOLECULE_TEST_TYPESENSE_NODE_DIR"), os.Getenv("TYPESENSE_HOST"), os.Getenv("TYPESENSE_API_KEY")
	if reference == "" || host == "" || key == "" {
		t.Skip("requires a live Typesense service and the pinned published TypeScript provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned TypeScript fixture")
	}
	ctx := t.Context()
	provider, err := New(Config{})
	if err != nil {
		t.Fatal("could not configure the live Typesense provider")
	}
	index := "go-typesense-reference-" + uuid.New()
	schema := search.Schema{
		Fields:     map[string]search.FieldType{"title": search.Text, "category": search.Keyword, "rating": search.Number},
		Filterable: []string{"category"}, Sortable: []string{"rating"},
	}
	if err := provider.CreateIndex(ctx, index, schema); err != nil {
		t.Fatal("could not create the isolated search index")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := provider.DeleteIndex(cleanup, index); err != nil {
			t.Error("could not remove the isolated search index")
		}
	})
	if err := provider.Index(ctx, index, search.Document{ID: "go-native", Fields: map[string]any{
		"title": "Native harbor", "category": "go-shared", "rating": 10,
	}}); err != nil {
		t.Fatal("could not index the native Typesense document")
	}
	const program = `
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir, index] = process.argv.slice(1);
const {createProvider} = await import(pathToFileURL(join(dir,'node_modules','@molecule','api-search-typesense','dist','index.js')));
const search = createProvider({connectionTimeoutSeconds:5,numRetries:0});
assert.equal((await search.getDocument(index,'go-native')).title,'Native harbor');
const imported = await search.bulkIndex(index,[
  {id:'go-reference',document:{title:'Reference harbor',category:'go-shared',rating:2}},
  {id:'go-hidden',document:{title:'Other harbor',category:'go-hidden',rating:1}},
]);
assert.equal(imported.indexed,2);
assert.equal(imported.failed,0);
const result = await search.search(index,{text:'harbor',filters:{category:'go-shared'},facets:['category'],
  sort:[{field:'rating',direction:'asc'}],highlight:true});
assert.equal(result.total,2);
assert.deepEqual(result.hits.map(hit=>hit.id),['go-reference','go-native']);
assert.deepEqual(result.facets.category,[{value:'go-shared',count:2}]);
assert.match(Object.values(result.hits[0].highlights).flat().join(' '),/<mark>harbor<\/mark>|<em>harbor<\/em>/);
await search.delete(index,'go-native');
`
	controlled, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	command := exec.CommandContext(controlled, "node", "--input-type=module", "--eval", program, reference, index)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TYPESENSE_HOST=" + host, "TYPESENSE_API_KEY=" + key}
	for _, binding := range []string{"TYPESENSE_PORT", "TYPESENSE_PROTOCOL"} {
		if value := os.Getenv(binding); value != "" {
			command.Env = append(command.Env, binding+"="+value)
		}
	}
	if err := command.Run(); err != nil {
		t.Fatalf("published Typesense contract failed: %v", err)
	}
	result, err := provider.Search(ctx, index, search.Query{
		Text: "harbor", Filters: map[string]any{"category": "go-shared"}, Facets: []string{"category"}, Highlight: true,
	})
	if err != nil || result.Total != 1 || len(result.Hits) != 1 || result.Hits[0].ID != "go-reference" ||
		!strings.Contains(strings.Join(result.Hits[0].Highlights["title"], ""), "harbor") ||
		len(result.Facets["category"]) != 1 || result.Facets["category"][0].Count != 1 {
		t.Fatal("Go did not consume the live TypeScript search document, facet and deletion")
	}
}
