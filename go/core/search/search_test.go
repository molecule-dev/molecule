package search_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/search"
)

func TestSearchWireShapes(t *testing.T) {
	const input = `{"text":"go-search","perPage":20,"sort":[{"field":"publishedAt","direction":"desc"}]}`
	var query search.Query
	if err := json.Unmarshal([]byte(input), &query); err != nil || query.Text != "go-search" || query.PerPage != 20 ||
		len(query.Sort) != 1 || query.Sort[0].Field != "publishedAt" || !query.Sort[0].Descending {
		t.Fatal("unchanged search request JSON did not decode")
	}
	encoded, err := json.Marshal(query)
	if err != nil || !strings.Contains(string(encoded), `"sort":[{"field":"publishedAt","direction":"desc"}]`) {
		t.Fatal("search result sort lost its encoded direction")
	}
	var legacy search.Sort
	if err := json.Unmarshal([]byte(`{"Field":"go-legacy","Descending":true}`), &legacy); err != nil || !legacy.Descending || legacy.Field != "go-legacy" {
		t.Fatal("legacy Go sort stopped decoding")
	}
	if err := json.Unmarshal([]byte(`{"field":"go-rank","direction":"invalid"}`), &legacy); err == nil {
		t.Fatal("invalid sort direction silently became ascending")
	}
	var document search.Document
	if err := json.Unmarshal([]byte(`{"id":"go-entry","document":{"title":"go-title"}}`), &document); err != nil || document.Fields["title"] != "go-title" {
		t.Fatal("nested index document has the wrong wire property")
	}
}
