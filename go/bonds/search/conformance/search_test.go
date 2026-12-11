package conformance_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	dbsqlite "github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/search/meilisearch"
	searchsqlite "github.com/molecule-dev/molecule/go/bonds/search/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/search/typesense"
	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestSearchSQLiteScopedSwap(t *testing.T) {
	open := func(name string) search.Provider {
		t.Helper()
		pool, err := dbsqlite.Open(t.Context(), filepath.Join(t.TempDir(), name+".sqlite"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = pool.Close() })
		provider, err := searchsqlite.New(pool)
		if err != nil {
			t.Fatal(err)
		}
		return provider
	}
	var application, independent bond.Registry
	initial, replacement := open("go-initial"), open("go-replacement")
	service := search.NewService(&application)
	const index = "go-scoped"
	for _, seed := range []struct {
		provider search.Provider
		title    string
	}{{initial, "go-initial"}, {replacement, "go-replacement"}} {
		if err := seed.provider.CreateIndex(t.Context(), index, search.Schema{Searchable: []string{"title"}}); err != nil {
			t.Fatal(err)
		}
		if err := seed.provider.Index(t.Context(), index, search.Document{ID: "go-document", Fields: map[string]any{"title": seed.title}}); err != nil {
			t.Fatal(err)
		}
		if err := search.SetProvider(&application, seed.provider); err != nil {
			t.Fatal(err)
		}
		if document, err := service.Get(t.Context(), index, "go-document"); err != nil || document["title"] != seed.title {
			t.Fatal("search service retained the previous provider after swapping")
		}
	}
	if _, err := search.NewService(&independent).Get(t.Context(), index, "go-document"); !errors.Is(err, search.ErrProvider) {
		t.Fatal("swapped provider escaped its original application")
	}
}

func TestMeilisearchLive(t *testing.T) {
	address := os.Getenv("MEILISEARCH_URL")
	key := os.Getenv("MEILISEARCH_API_KEY")
	if address == "" || key == "" {
		t.Skip("set the Meilisearch service bindings for live contract checks")
	}
	p, err := meilisearch.New(meilisearch.Config{URL: address, APIKey: key, Prefix: "go-search-", TaskTimeout: 40 * time.Second})
	if err != nil {
		t.Fatal("could not initialize Meilisearch provider")
	}
	if err = p.Ping(t.Context()); err != nil {
		t.Fatal("Meilisearch is unreachable")
	}
	exercise(t, p, "Go Alpha")
	t.Run("caller-task-budget", func(t *testing.T) {
		provider, err := meilisearch.New(meilisearch.Config{URL: address, APIKey: key, Prefix: "go-search-", DisableTaskTimeout: true})
		if err != nil {
			t.Fatal("could not configure the caller-owned Meilisearch task budget")
		}
		exercise(t, provider, "Go Alpha")
	})
}

func TestSearchCredentialScopeAndRedirects(t *testing.T) {
	type pinger interface{ Ping(context.Context) error }
	const key = "go-synthetic-search-key"
	for _, fixture := range []struct {
		name, header, expected string
		bind                   func(*testing.T, string)
		provider               func(address string) (pinger, error)
		config                 any
	}{
		{"meilisearch", "Authorization", "Bearer " + key, func(t *testing.T, address string) {
			t.Setenv("MEILISEARCH_API_KEY", key)
			t.Setenv("MEILISEARCH_URL", address)
		}, func(address string) (pinger, error) {
			return meilisearch.New(meilisearch.Config{URL: address})
		}, meilisearch.Config{APIKey: key}},
		{"typesense", "X-TYPESENSE-API-KEY", key, func(t *testing.T, address string) {
			t.Setenv("TYPESENSE_API_KEY", key)
			t.Setenv("TYPESENSE_HOST", "")
			t.Setenv("TYPESENSE_PROTOCOL", "")
			port := "8108"
			if address != "" {
				var err error
				_, port, err = net.SplitHostPort(strings.TrimPrefix(address, "http://"))
				if err != nil {
					t.Fatal("invalid Typesense fixture endpoint")
				}
			}
			t.Setenv("TYPESENSE_PORT", port)
		}, func(address string) (pinger, error) {
			return typesense.New(typesense.Config{URL: address})
		}, typesense.Config{APIKey: key}},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			var requests atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				count := requests.Add(1)
				if r.URL.Path != "/health" {
					t.Error("search probe followed a redirect")
				}
				if count == 1 {
					if r.Header.Get(fixture.header) != "" {
						t.Error("explicit search endpoint received the ambient credential")
					}
					w.WriteHeader(http.StatusOK)
					return
				}
				if r.Header.Get(fixture.header) != fixture.expected {
					t.Error("configured search endpoint did not receive its credential")
				}
				http.Redirect(w, r, "/go-unexpected", http.StatusTemporaryRedirect)
			}))
			defer srv.Close()
			fixture.bind(t, "")
			p, err := fixture.provider(srv.URL)
			if err != nil || p.Ping(t.Context()) != nil || requests.Load() != 1 {
				t.Fatal("explicit search health probe failed")
			}
			fixture.bind(t, srv.URL)
			p, err = fixture.provider("")
			if err != nil || p.Ping(t.Context()) == nil || requests.Load() != 2 {
				t.Fatal("configured authenticated search health probe did not reject the redirect")
			}
			data, err := json.Marshal(fixture.config)
			if err != nil || strings.Contains(string(data), key) || strings.Contains(fmt.Sprintf("%#v", fixture.config), key) {
				t.Fatal("search configuration exposed a credential")
			}
		})
	}
}

func TestTypesenseLive(t *testing.T) {
	host, key := os.Getenv("TYPESENSE_HOST"), os.Getenv("TYPESENSE_API_KEY")
	if host == "" || key == "" {
		t.Skip("set the Typesense service bindings for live contract checks")
	}
	port, protocol := os.Getenv("TYPESENSE_PORT"), os.Getenv("TYPESENSE_PROTOCOL")
	if port == "" {
		port = "8108"
	}
	if protocol == "" {
		protocol = "http"
	}
	address := protocol + "://" + net.JoinHostPort(host, port)
	p, err := typesense.New(typesense.Config{URL: address, APIKey: key, Prefix: "go-search-"})
	if err != nil {
		t.Fatal("could not initialize Typesense provider")
	}
	if err = p.Ping(t.Context()); err != nil {
		t.Fatal("Typesense is unreachable")
	}
	exercise(t, p, "go news (retail)")
	if ip := net.ParseIP(host); host == "localhost" || ip != nil && ip.IsLoopback() {
		t.Run("cluster-failover", func(t *testing.T) {
			var outageCalls atomic.Int64
			outage := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet || r.URL.Path != "/health" {
					t.Error("failed Typesense node received a request after local failover")
				}
				outageCalls.Add(1)
				w.WriteHeader(http.StatusServiceUnavailable)
			}))
			t.Cleanup(outage.Close)
			outageAddress := outage.Listener.Addr().(*net.TCPAddr)
			livePort, err := strconv.Atoi(port)
			if err != nil {
				t.Fatal("configured live Typesense port is invalid")
			}
			cluster, err := typesense.New(typesense.Config{APIKey: key, Prefix: "go-search-", Nodes: []typesense.Node{
				{Host: outageAddress.IP.String(), Port: outageAddress.Port, Protocol: "http"},
				{Host: host, Port: livePort, Protocol: protocol},
			}})
			if err != nil || cluster.Ping(t.Context()) != nil {
				t.Fatal("could not fail over to the local live Typesense node")
			}
			exercise(t, cluster, "go news (retail)")
			if outageCalls.Load() != 1 {
				t.Fatal("Typesense did not keep the healthy local node for its CRUD contract")
			}
		})
	}
	t.Run("large-page-and-safe-highlights", func(t *testing.T) {
		name := "pagination-" + strings.ToLower(rand.Text())
		schema := search.Schema{Fields: map[string]search.FieldType{"title": search.Text, "rank": search.Number}, Sortable: []string{"rank"}}
		if err := p.CreateIndex(t.Context(), name, schema); err != nil {
			t.Fatalf("could not create an isolated Typesense pagination index: %v", err)
		}
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := p.DeleteIndex(ctx, name); err != nil {
				t.Error("could not remove isolated Typesense pagination index")
			}
		})
		if err := p.CreateIndex(t.Context(), name, schema); err != nil {
			t.Fatal("Typesense collection creation was not idempotent")
		}
		documents := make([]search.Document, 503)
		for i := range documents {
			documents[i] = search.Document{ID: fmt.Sprintf("go-%03d", i), Fields: map[string]any{"rank": i, "title": "<kbd>go & alpha</kbd>"}}
		}
		documents[502].Fields["title"] = []string{"go", "beta"}
		bulk, err := p.BulkIndex(t.Context(), name, documents)
		if err != nil || bulk.Indexed != 502 || bulk.Failed != 1 || bulk.Errors["go-502"] != "Typesense rejected the document." {
			t.Fatalf("Typesense changed the normalized mixed-type bulk result: %v", err)
		}
		result, err := p.Search(t.Context(), name, search.Query{Text: "alpha", PerPage: 251, Page: 2, Highlight: true, Sort: []search.Sort{{Field: "rank"}}})
		if err != nil || result.Total != 502 || result.PerPage != 251 || result.Page != 2 || len(result.Hits) != 251 ||
			result.Hits[0].ID != "go-251" || result.Hits[250].ID != "go-501" {
			t.Fatalf("live Typesense large-page continuation changed hit order or totals: %v", err)
		}
		if snippets := result.Hits[0].Highlights["title"]; len(snippets) != 1 || snippets[0] != "&lt;kbd&gt;go &amp; <em>alpha</em>&lt;/kbd&gt;" {
			t.Fatal("real Typesense highlights failed to preserve safe source text and the search match")
		}
		count, err := p.Search(t.Context(), name, search.Query{Text: "alpha", CountOnly: true})
		if err != nil || count.Total != 502 || count.PerPage != 0 || count.Page != 1 || len(count.Hits) != 0 {
			t.Fatalf("real Typesense count-only query did not preserve the match total: %v", err)
		}
	})
	t.Run("nested", func(t *testing.T) {
		name := "nested-" + strings.ToLower(rand.Text())
		schema := search.Schema{Fields: map[string]search.FieldType{"owner.name": search.Text}, Filterable: []string{"owner.name"}}
		if err := p.CreateIndex(t.Context(), name, schema); err != nil {
			t.Fatal("Typesense did not create the nested schema")
		}
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := p.DeleteIndex(ctx, name); err != nil {
				t.Error("could not remove isolated Typesense nested index")
			}
		})
		doc := search.Document{ID: "go-document", Fields: map[string]any{"owner": map[string]any{"name": "go-editor"}}}
		if err := p.Index(t.Context(), name, doc); err != nil {
			t.Fatal("Typesense rejected a nested index document")
		}
		result, err := p.Search(t.Context(), name, search.Query{Text: "go-editor", Fields: []string{"owner.name"},
			Filters: map[string]any{"owner.name": "go-editor"}})
		if err != nil || len(result.Hits) != 1 || result.Hits[0].ID != doc.ID {
			t.Fatalf("Typesense did not search and filter the nested field (hits %d): %v", len(result.Hits), err)
		}
	})
}

func exercise(t *testing.T, p search.Provider, suggestionText string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	var registry, independent bond.Registry
	service := search.NewService(&registry)
	if search.HasProvider(&registry) {
		t.Fatal("search inherited a provider from another registry")
	}
	if _, err := service.Search(ctx, "go-missing", search.Query{}); !errors.Is(err, search.ErrProvider) {
		t.Fatal("missing search bond was not reported")
	}
	if err := search.SetProvider(&registry, p); err != nil || !search.HasProvider(&registry) || search.HasProvider(&independent) {
		t.Fatal("search configuration did not stay scoped to the selected registry")
	}
	p = service
	name := "contract-" + strings.ToLower(rand.Text())
	schema := search.Schema{
		Fields:     map[string]search.FieldType{"title": search.Text, "category": search.Keyword, "rank": search.Number},
		Searchable: []string{"title"}, Filterable: []string{"category"}, Sortable: []string{"rank"},
	}
	if err := p.CreateIndex(ctx, name, schema); err != nil {
		t.Fatalf("isolated search index creation failed: %v", err)
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		if err := p.DeleteIndex(cleanup, name); err != nil {
			t.Error("could not remove isolated search fixture")
		}
	}()
	first := search.Document{ID: "go-first", Fields: map[string]any{"title": "Go Alpha", "category": "go news (retail)", "rank": 1}}
	second := search.Document{ID: "go-second", Fields: map[string]any{"title": "Go Beta", "category": "go news (retail)", "rank": 2}}
	third := search.Document{ID: "go-third", Fields: map[string]any{"title": "Go Gamma", "category": "go other", "rank": 3}}
	if err := p.Index(ctx, name, first); err != nil {
		t.Fatalf("single document indexing failed: %v", err)
	}
	bulk, err := p.BulkIndex(ctx, name, []search.Document{second, third})
	if err != nil || bulk.Indexed != 2 || bulk.Failed != 0 {
		t.Fatalf("bulk indexing acknowledged %d documents and reported %d failures: %v", bulk.Indexed, bulk.Failed, err)
	}
	if err = p.Delete(ctx, name, ""); err == nil {
		t.Fatal("unsafe empty document delete accepted")
	}
	browse, err := p.Search(ctx, name, search.Query{Text: "   ", PerPage: 1, Page: 2, Sort: []search.Sort{{Field: "rank"}}})
	if err != nil || browse.Total != 3 || len(browse.Hits) != 1 || browse.Hits[0].ID != second.ID {
		t.Fatalf("browse mode failed to page sorted documents: %v (total %d)", err, browse.Total)
	}
	filtered, err := p.Search(ctx, name, search.Query{Text: "", Filters: map[string]any{"category": "go news (retail)"}, Facets: []string{"category"}})
	if err != nil || filtered.Total != 2 || len(filtered.Facets["category"]) != 1 || filtered.Facets["category"][0].Count != 2 {
		t.Fatalf("filter or facet count changed: %v (total %d)", err, filtered.Total)
	}
	counted, err := p.Search(ctx, name, search.Query{CountOnly: true, Filters: map[string]any{"category": "go news (retail)"}, Facets: []string{"category"}})
	if err != nil || counted.Total != 2 || len(counted.Hits) != 0 || counted.PerPage != 0 || len(counted.Facets["category"]) != 1 {
		t.Fatalf("count-only search lost the total or facets: %v (total %d)", err, counted.Total)
	}
	matched, err := p.Search(ctx, name, search.Query{Text: "alpha", Highlight: true})
	if err != nil || len(matched.Hits) != 1 || matched.Hits[0].ID != first.ID ||
		matched.Hits[0].Score <= 0 || len(matched.Hits[0].Highlights["title"]) != 1 {
		t.Fatalf("text, rank, or highlight was omitted: %v", err)
	}
	suggestions, err := p.Suggest(ctx, name, "Alp", search.SuggestOptions{Limit: 2, Fields: []string{"title"}})
	if err != nil || len(suggestions) == 0 || suggestions[0].Text != suggestionText {
		t.Fatalf("suggestion did not match the provider's display text: %v", err)
	}
	doc, err := p.Get(ctx, name, first.ID)
	if err != nil || doc["title"] != "Go Alpha" || doc["id"] != nil {
		t.Fatalf("read document lost public fields: %v", err)
	}
	if err = p.Delete(ctx, name, first.ID); err != nil {
		t.Fatalf("document removal failed: %v", err)
	}
	if doc, err = p.Get(ctx, name, first.ID); err != nil || doc != nil {
		t.Fatal("deleted document remained readable")
	}
}
