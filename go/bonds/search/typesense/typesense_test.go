package typesense

import (
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/molecule-dev/molecule/go/core/search"
)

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
			if query.Get("prefix") != "true" || query.Get("num_typos") != "2" || query.Get("query_by") != "title" || query.Get("per_page") != "3" {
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
		_, _ = w.Write([]byte(`{"found":1,"hits":[{"document":{"id":"go-fixture","title":"go-suggestion"},"text_match":65}]}`))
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
		if err != nil || len(results) != 1 || results[0].Score != 65 || results[0].Text != "go-suggestion" {
			t.Fatal("Typesense suggestion response changed its text or rank")
		}
	}
	if result, err := provider.Search(ctx, "contract", search.Query{Text: "go-search"}); err != nil || result.Total != 1 {
		t.Fatal("regular search did not return the expected page")
	}
}
