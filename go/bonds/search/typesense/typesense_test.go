package typesense

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/search"
)

func TestTypesenseSearchPaginatesAndEscapesSnippets(t *testing.T) {
	var requests atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		start, end := query.Get("highlight_start_tag"), query.Get("highlight_end_tag")
		if r.URL.Path != "/collections/go-contract/documents/search" || query.Get("q") != " go text " ||
			query.Has("per_page") || query.Has("page") || start == "" || end == "" || start == end || strings.ContainsAny(start+end, "<>&") {
			t.Error("the Typesense query did not keep its text, offset mode, or private highlight markers")
		}
		var size, offset int
		switch requests.Add(1) {
		case 1:
			if query.Get("offset") != "251" || query.Get("limit") != "250" {
				t.Error("invalid first Typesense offset or limit")
			}
			size, offset = 250, 251
		case 2:
			if query.Get("offset") != "501" || query.Get("limit") != "1" {
				t.Error("invalid continuation Typesense offset or limit")
			}
			size, offset = 1, 501
		default:
			t.Error("unexpected Typesense continuation")
		}
		hits := make([]map[string]any, size)
		for i := range hits {
			hits[i] = map[string]any{"document": map[string]any{"id": fmt.Sprintf("go-%d", offset+i)}, "text_match": 21,
				"highlights": []map[string]string{{"field": "omitted"}}}
		}
		if size > 0 && offset == 251 {
			hits[0]["highlights"] = []map[string]string{{"field": "title", "snippet": "<kbd>go & " + start + "text" + end + "</kbd>"},
				{"field": "missing"}, {"field": "empty", "snippet": ""}}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"found": 502, "hits": hits,
			"facet_counts": []map[string]any{{"field_name": "tag", "counts": []search.Facet{{Value: "go", Count: 502}}}}})
	}))
	t.Cleanup(server.Close)
	provider, err := New(Config{URL: server.URL, Prefix: "go-"})
	if err != nil {
		t.Fatal(err)
	}
	result, err := provider.Search(t.Context(), "contract", search.Query{Text: " go text ", Page: 2, PerPage: 251, Highlight: true, Facets: []string{"tag"}})
	if err != nil || requests.Load() != 2 || len(result.Hits) != 251 || result.Total != 502 || result.Page != 2 || result.PerPage != 251 ||
		result.Hits[0].ID != "go-251" || result.Hits[250].ID != "go-501" || len(result.Facets["tag"]) != 1 || result.Facets["tag"][0].Count != 502 {
		t.Fatal("the Typesense continuation did not preserve ranking, totals, facets, or pagination")
	}
	highlights := result.Hits[0].Highlights
	if len(highlights) != 2 || len(highlights["title"]) != 1 || highlights["title"][0] != "&lt;kbd&gt;go &amp; <em>text</em>&lt;/kbd&gt;" ||
		len(highlights["empty"]) != 1 || highlights["empty"][0] != "" || result.Hits[1].Highlights != nil {
		t.Fatal("Typesense results lost valid highlights, emitted source markup, or retained missing snippets")
	}
}

func TestTypesenseSchemaAndBulkConfirmation(t *testing.T) {
	var imports atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/collections":
			var payload struct {
				Name               string
				EnableNestedFields bool `json:"enable_nested_fields"`
				Fields             []map[string]any
			}
			if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&payload) != nil ||
				payload.Name != "go-contract" || !payload.EnableNestedFields || len(payload.Fields) != 2 {
				t.Error("invalid Typesense schema wire envelope")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			category, text := payload.Fields[0], payload.Fields[1]
			if category["name"] != "category" || category["type"] != "string" || category["facet"] != true || category["sort"] != false ||
				text["name"] != "title" || text["type"] != "string*" || text["optional"] != true || text["facet"] != false || text["sort"] != false {
				t.Error("Typesense field encoding did not preserve mapping, optional text, or schema roles")
			}
			w.WriteHeader(http.StatusConflict)
		case "/collections/go-contract/documents/import":
			if r.Method != http.MethodPost || r.URL.Query().Get("action") != "upsert" {
				t.Error("invalid TypeScript-compatible Typesense bulk operation")
			}
			decoder := json.NewDecoder(r.Body)
			for _, id := range []string{"go-accepted", "go-rejected"} {
				var doc map[string]string
				if decoder.Decode(&doc) != nil || doc["id"] != id {
					t.Error("Typesense bulk request lost the caller's document identities or order")
				}
			}
			if !errors.Is(decoder.Decode(new(any)), io.EOF) {
				t.Error("Typesense bulk request contained excess documents")
			}
			response := "{\"success\":true}\n"
			if imports.Add(1) == 1 {
				response += `{"success":false,"code":400,"error":"go-private-upstream-diagnostic"}`
			}
			_, _ = io.WriteString(w, response)
		default:
			t.Error("unexpected Typesense write")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	provider, err := New(Config{URL: server.URL, Prefix: "go-"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	schema := search.Schema{Fields: map[string]search.FieldType{"title": search.Text, "category": search.Keyword}, Filterable: []string{"category"}}
	if err = provider.CreateIndex(ctx, "contract", schema); err != nil {
		t.Fatal("a preexisting Typesense index was not treated as success")
	}
	docs := []search.Document{{ID: "go-accepted"}, {ID: "go-rejected"}}
	if result, err := provider.BulkIndex(ctx, "contract", docs); err != nil || result.Indexed != 1 || result.Failed != 1 ||
		result.Errors["go-rejected"] != "Typesense rejected the document." {
		t.Fatal("the ordered TypeScript-compatible bulk confirmation changed")
	}
	if result, err := provider.BulkIndex(ctx, "contract", docs); err == nil || result.Indexed != 0 {
		t.Fatal("an incomplete bulk reply reported misleading partial confirmation")
	}
	if result, err := provider.BulkIndex(ctx, "", nil); err != nil || result.Errors == nil || imports.Load() != 2 {
		t.Fatal("an empty bulk operation attempted to write")
	}
}

func TestTypesenseSuggestionWireContract(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/collections/go-contract/documents/search" ||
			r.Header.Get("X-TYPESENSE-API-KEY") != "go-typesense-fixture" {
			t.Error("configured Typesense endpoint, scope or credential changed")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		query := r.URL.Query()
		switch query.Get("q") {
		case "go-fuzzy":
			if query.Get("prefix") != "true" || query.Get("num_typos") != "2" || query.Get("query_by") != "title" || query.Get("per_page") != "3" || query.Has("page") {
				t.Error("fuzzy suggestion options were lost in the Typesense request")
			}
		case "go-prefix":
			if query.Get("prefix") != "true" || query.Has("num_typos") || query.Get("query_by") != "*" || query.Get("per_page") != "10" {
				t.Error("default suggestion options were lost in the Typesense request")
			}
		case "go-search":
			if query.Has("prefix") || query.Has("num_typos") {
				t.Error("regular search unexpectedly changed the text matching policy")
			}
		default:
			t.Error("unexpected Typesense query")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"found":2,"hits":[{"document":{"id":"go-fixture","zlabel":"go-suggestion","title":"go-matching-field"},"text_match":65},{"document":{"id":"go-empty","count":2},"text_match":40}]}`))
	}))
	t.Cleanup(server.Close)
	address, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	host, port, err := net.SplitHostPort(address.Host)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TYPESENSE_HOST", host)
	t.Setenv("TYPESENSE_PORT", port)
	t.Setenv("TYPESENSE_PROTOCOL", address.Scheme)
	t.Setenv("TYPESENSE_API_KEY", "go-typesense-fixture")
	provider, err := New(Config{Prefix: "go-"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	for _, request := range []struct {
		text    string
		options search.SuggestOptions
	}{{"go-fuzzy", search.SuggestOptions{Limit: 3, Fields: []string{"title"}, Fuzzy: true}}, {"go-prefix", search.SuggestOptions{}}} {
		results, err := provider.Suggest(ctx, "contract", request.text, request.options)
		if err != nil || len(results) != 2 || results[0].Score != 65 || results[0].Text != "go-suggestion" || results[1].Score != 40 || results[1].Text != "" {
			t.Fatal("Typesense suggestion response changed its text or rank")
		}
	}
	if result, err := provider.Search(ctx, "contract", search.Query{Text: "go-search"}); err != nil || result.Total != 2 {
		t.Fatal("regular search did not return the expected page")
	}
}

func TestTypesenseClusterReadFailover(t *testing.T) {
	var mutations, replicaRequests atomic.Int64
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-TYPESENSE-API-KEY") != "go-cluster-fixture" {
			t.Error("primary did not receive its explicitly scoped credential")
		}
		if r.Method == http.MethodPost {
			mutations.Add(1)
		}
		if r.URL.Path == "/collections/go-forbidden/documents/go-item" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(primary.Close)
	secondary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		replicaRequests.Add(1)
		if r.Header.Get("X-TYPESENSE-API-KEY") != "go-cluster-fixture" || r.URL.Path != "/health" {
			t.Error("replica received the wrong request or credential")
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(secondary.Close)
	node := func(server *httptest.Server) Node {
		address := server.Listener.Addr().(*net.TCPAddr)
		return Node{Host: address.IP.String(), Port: address.Port, Protocol: "http"}
	}
	settings := Config{Nodes: []Node{node(primary), node(secondary)}, APIKey: "go-cluster-fixture"}
	provider, err := New(settings)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Get(t.Context(), "go-forbidden", "go-item"); err == nil || replicaRequests.Load() != 0 {
		t.Fatal("authorization failure was retried or swallowed")
	}
	if err := provider.CreateIndex(t.Context(), "go-ambiguous-write", search.Schema{}); err == nil || mutations.Load() != 1 || replicaRequests.Load() != 0 {
		t.Fatal("an ambiguous write was replayed or reported as committed")
	}
	if err := provider.Ping(t.Context()); err != nil || replicaRequests.Load() != 1 {
		t.Fatal("unavailable primary did not fail over to the configured replica")
	}
	if err := provider.Ping(t.Context()); err != nil || replicaRequests.Load() != 2 {
		t.Fatal("the provider did not retain the working replica")
	}
	zero := 0
	settings.NumRetries = &zero
	provider, err = New(settings)
	if err != nil {
		t.Fatal(err)
	}
	if err = provider.Ping(t.Context()); err == nil || replicaRequests.Load() != 2 {
		t.Fatal("explicitly disabled retries still failed over")
	}
	settings.URL = primary.URL
	if _, err = New(settings); err == nil {
		t.Fatal("conflicting node configuration was accepted")
	}
}

func TestTypesenseAttemptTimeout(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	t.Cleanup(server.Close)
	zero := 0
	provider, err := New(Config{URL: server.URL, ConnectionTimeout: 45 * time.Millisecond, NumRetries: &zero})
	if err != nil {
		t.Fatal(err)
	}
	var failure *httpclient.Error
	if err = provider.Ping(t.Context()); !errors.As(err, &failure) || !failure.Timeout || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("configured connection timeout was not preserved: %v", err)
	}
}
