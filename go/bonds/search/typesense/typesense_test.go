package typesense

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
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
