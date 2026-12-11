package elasticsearch

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/search"
)

func TestElasticsearchWireContract(t *testing.T) {
	var requests atomic.Int64
	var gets atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("Authorization") != "ApiKey go-fixture" {
			t.Error("configured API key scheme was omitted")
		}
		w.Header().Set("Content-Type", "application/json")
		path := r.URL.EscapedPath()
		var body any
		switch r.Method + " " + path {
		case "PUT /proxy/go-documents":
			data, err := io.ReadAll(r.Body)
			if err != nil || !containsAll(string(data), `"title":{"type":"text"}`, `"money":{"type":"double"}`, `"point":{"type":"geo_point"}`) {
				t.Error("index mapping fields did not match the Elasticsearch contract")
			}
			body = map[string]bool{"acknowledged": true}
		case "DELETE /proxy/go-documents":
			body = map[string]bool{"acknowledged": true}
		case "PUT /proxy/go-documents/_doc/go-id%20%3F%23":
			if r.URL.Query().Get("refresh") != "wait_for" {
				t.Error("indexing did not wait for search visibility")
			}
			var document map[string]string
			if json.NewDecoder(r.Body).Decode(&document) != nil || document["title"] != "go-written" || len(document) != 1 {
				t.Error("document was not stored verbatim")
			}
			body = map[string]string{"result": "created"}
		case "GET /proxy/go-documents/_doc/go-id%20%3F%23":
			if gets.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			body = map[string]any{"_source": map[string]string{"title": "go-written"}}
		case "GET /proxy/go-documents/_doc/go-missing":
			w.WriteHeader(http.StatusNotFound)
			return
		case "GET /proxy/go-documents/_doc/go-auth":
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, "go-private-vendor-detail")
			return
		case "DELETE /proxy/go-documents/_doc/go-id%20%3F%23":
			if r.URL.Query().Get("refresh") != "wait_for" {
				t.Error("delete did not wait for search visibility")
			}
			body = map[string]string{"result": "deleted"}
		case "POST /proxy/_bulk":
			s := bufio.NewScanner(r.Body)
			var records []string
			for s.Scan() {
				records = append(records, s.Text())
			}
			if r.Header.Get("Content-Type") != "application/x-ndjson" || r.URL.Query().Get("refresh") != "wait_for" ||
				len(records) != 4 || !containsAll(records[0], `"_index":"go-documents"`, `"_id":"go-accepted"`) ||
				!strings.Contains(records[2], `"_id":"go-invalid"`) {
				t.Error("bulk write was not scoped NDJSON")
			}
			body = map[string]any{"errors": true, "items": []any{
				map[string]any{"index": map[string]any{"_id": "go-accepted", "status": 201}},
				map[string]any{"index": map[string]any{"_id": "go-invalid", "status": 400, "error": map[string]string{"reason": "invalid mapping"}}},
			}}
		case "POST /proxy/go-documents/_search":
			data, err := io.ReadAll(r.Body)
			if err != nil {
				t.Error(err)
			}
			if strings.Contains(string(data), `"match_all"`) {
				if !containsAll(string(data), `"from":2`, `"size":2`, `"active":{"value":true}`, `"money":{"order":"desc"}`) ||
					strings.Contains(string(data), `"highlight"`) {
					t.Error("browse omitted filters, sorting or pagination, or attempted term highlighting")
				}
			} else if strings.Contains(string(data), `"fuzziness":"AUTO"`) {
				if !containsAll(string(data), `"fields":["title"]`, `"size":1`) {
					t.Error("suggestion did not preserve field and limit")
				}
			} else if !containsAll(string(data), `"type":"best_fields"`, `"encoder":"html"`, `"aggs"`, `"_source":["title"]`) {
				t.Error("full text did not preserve highlights, projections and facets")
			}
			reply := `{"hits":{"total":{"value":2},"hits":[{"_id":"go-hit","_score":1.5,"_source":{"z":"go-first","title":"go-hit"},"highlight":{"title":["<em>go</em>-hit"]}}]},"aggregations":{"active":{"buckets":[{"key":1,"doc_count":2}]}}}`
			_, _ = fmt.Fprint(w, reply)
			return
		default:
			t.Errorf("unexpected search operation %s %s", r.Method, path)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(body)
	}))
	defer server.Close()
	provider, err := New(Config{Node: server.URL + "/proxy", APIKey: "go-fixture", IndexPrefix: "go"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	index := "documents"
	schema := search.Schema{Fields: map[string]search.FieldType{"title": search.Text, "money": search.Number, "point": search.Geo}}
	if err := provider.CreateIndex(ctx, index, schema); err != nil {
		t.Fatal(err)
	}
	schema.Filterable = []string{"title"}
	before := requests.Load()
	if err := provider.CreateIndex(ctx, index, schema); !errors.Is(err, ErrInput) || requests.Load() != before {
		t.Fatal("search accepted an analyzed field as exact filter")
	}
	document := search.Document{ID: "go-id ?#", Fields: map[string]any{"title": "go-written"}}
	if err := provider.Index(ctx, index, document); err != nil {
		t.Fatal(err)
	}
	if result, err := provider.Get(ctx, index, document.ID); err != nil || result["title"] != "go-written" || gets.Load() != 2 {
		t.Fatal("idempotent get did not retry the transient node failure")
	}
	if missing, err := provider.Get(ctx, index, "go-missing"); err != nil || missing != nil {
		t.Fatal("optional document read did not distinguish absence")
	}
	if _, err := provider.Get(ctx, index, "go-auth"); !errors.Is(err, ErrUnauthorized) || strings.Contains(err.Error(), "go-private-vendor-detail") {
		t.Fatal("authorization failure did not provide a safe typed diagnostic")
	}
	bulk, err := provider.BulkIndex(ctx, index, []search.Document{
		{ID: "go-accepted", Fields: map[string]any{"title": "go-first"}}, {ID: "go-invalid", Fields: map[string]any{"title": "go-second"}},
	})
	if err != nil || bulk.Indexed != 1 || bulk.Failed != 1 || bulk.Errors["go-invalid"] != "invalid mapping" {
		t.Fatalf("bulk operation did not account for each document: %+v %v", bulk, err)
	}
	browse, err := provider.Search(ctx, index, search.Query{Text: " ", Page: 2, PerPage: 2, Highlight: true,
		Filters: map[string]any{"active": true}, Sort: []search.Sort{{Field: "money", Descending: true}}})
	if err != nil || browse.Total != 2 || browse.Page != 2 || len(browse.Hits) != 1 || browse.Hits[0].Score != 1.5 {
		t.Fatalf("unexpected browse result: %+v %v", browse, err)
	}
	query, err := provider.Search(ctx, index, search.Query{Text: "go", Facets: []string{"active"}, Fields: []string{"title"}, Highlight: true})
	if err != nil || len(query.Facets["active"]) != 1 || query.Facets["active"][0].Value != "1" || query.Facets["active"][0].Count != 2 ||
		len(query.Hits) != 1 || len(query.Hits[0].Highlights["title"]) != 1 {
		t.Fatalf("facet or highlight did not survive normalization: %+v %v", query, err)
	}
	suggestions, err := provider.Suggest(ctx, index, "go", search.SuggestOptions{Fuzzy: true, Limit: 1, Fields: []string{"title"}})
	if err != nil || len(suggestions) != 1 || suggestions[0].Text != "go-first" {
		t.Fatalf("suggestion response diverged from the wire order: %+v %v", suggestions, err)
	}
	if err := provider.Delete(ctx, index, document.ID); err != nil {
		t.Fatal(err)
	}
	if err := provider.DeleteIndex(ctx, index); err != nil {
		t.Fatal(err)
	}
}

func containsAll(text string, stringsToFind ...string) bool {
	for _, sub := range stringsToFind {
		if !strings.Contains(text, sub) {
			return false
		}
	}
	return true
}
