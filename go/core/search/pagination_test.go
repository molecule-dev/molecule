package search

import (
	"encoding/json"
	"math"
	"testing"
)

func TestQueryPaginationKeepsAnExplicitCountOnlyRequest(t *testing.T) {
	var q Query
	if err := json.Unmarshal([]byte(`{"text":"go","page":2,"perPage":0,"facets":["kind"]}`), &q); err != nil {
		t.Fatal(err)
	}
	page, size, offset, err := q.Pagination()
	if err != nil || !q.CountOnly || q.Text != "go" || len(q.Facets) != 1 || page != 2 || size != 0 || offset != 0 {
		t.Fatal("explicit zero pagination did not retain a count-only request")
	}
	wire, err := json.Marshal(q)
	if err != nil {
		t.Fatal(err)
	}
	var encoded map[string]any
	if json.Unmarshal(wire, &encoded) != nil || encoded["perPage"] != float64(0) || encoded["page"] != float64(2) {
		t.Fatal("count-only pagination did not round-trip through the public JSON")
	}
	for _, input := range []Query{{}, {PerPage: 20}} {
		if page, size, offset, err = input.Pagination(); err != nil || page != 1 || size != 20 || offset != 0 {
			t.Fatal("empty Go queries or an explicit default page size changed")
		}
	}
	if _, _, _, err = (Query{Page: math.MaxInt, PerPage: 2}).Pagination(); err == nil {
		t.Fatal("overflowing pagination was accepted")
	}
	for _, malformed := range []string{`{"page":0}`, `{"perPage":-1}`} {
		if json.Unmarshal([]byte(malformed), new(Query)) == nil {
			t.Fatal("invalid explicit pagination was accepted")
		}
	}
}
