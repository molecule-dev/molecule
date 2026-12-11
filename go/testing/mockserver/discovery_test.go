package mockserver

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
)

func TestFixtureDiscoveryFromLiveMountedRoutes(t *testing.T) {
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, "go-posts.json"), []byte(`[{"id":"go-first","name":"Go directory fixture"}]`), 0o600); err != nil {
		t.Fatal(err)
	}
	applicationHandler := func(http.ResponseWriter, *http.Request) {
		t.Error("the mock server invoked a registered application handler")
	}
	router := chi.NewRouter()
	router.Route("/api", func(api chi.Router) {
		api.Get("/go-posts", applicationHandler)
		api.Get("/go-posts/{slug}", applicationHandler)
		api.Get("/go-posts/{slug}/go-comments", applicationHandler)
		api.Get("/go-projects", applicationHandler)
		api.Get("/reports/go-summary", applicationHandler)
		api.Post("/go-discovery", applicationHandler)
		api.Delete("/go-discovery/{id}", applicationHandler)
		api.Head("/go-unused", applicationHandler)
	})
	server, err := Start(t.Context(), Config{FixturesPath: directory, Router: router, PaginatedRoutes: []string{"/go-posts"}})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close(t.Context())
	client := &http.Client{Timeout: 3 * time.Second}
	for _, expectation := range []struct {
		method, path, body string
		status             int
		missing            bool
	}{
		{"GET", "/go-posts", `{"data":[{"id":"go-first","name":"Go directory fixture"}],"total":1}`, 200, false},
		{"GET", "/go-posts?_state=empty", `{"data":[],"total":0}`, 200, false},
		{"GET", "/go-posts/go-first", `{"id":"go-first","name":"Go directory fixture"}`, 200, false},
		{"GET", "/go-posts/go-first/go-comments", `{}`, 200, false},
		{"GET", "/go-projects", `[]`, 200, false},
		{"GET", "/reports/go-summary", `{}`, 200, false},
		{"POST", "/go-discovery", `{}`, 201, false},
		{"DELETE", "/go-discovery/go-item", "", 204, false},
		{"GET", "/go-missing", `[]`, 200, true},
	} {
		request, err := http.NewRequestWithContext(t.Context(), expectation.method, server.URL+"/api"+expectation.path, nil)
		if err != nil {
			t.Fatal(err)
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(response.Body)
		response.Body.Close()
		if err != nil || response.StatusCode != expectation.status || string(body) != expectation.body ||
			(response.Header.Get("X-Mock-Unmatched") == "true") != expectation.missing {
			t.Fatalf("unexpected discovered mock response for %s %s: %d %s", request.Method, expectation.path, response.StatusCode, body)
		}
	}
	raw, err := server.SerializeFixtures()
	if err != nil || !strings.Contains(string(raw), `"GET /api/go-posts/:slug/go-comments"`) ||
		strings.Contains(string(raw), `"GET /api/go-posts/:slug"`) || strings.Contains(string(raw), "go-unused") {
		t.Fatal("the browser fixture snapshot did not preserve the combined route set")
	}
}

func TestMockFixturePaginationRequiresAKnownCollection(t *testing.T) {
	config := Config{Fixtures: []Fixture{{Method: http.MethodGet, Path: "/go-report", Success: json.RawMessage(`{"summary":"go-fixture"}`)}}}
	for _, path := range []string{"/go-missing", "/go-report"} {
		config.PaginatedRoutes = []string{path}
		if entries, err := BuildFixtureSet(config); err == nil || entries != nil {
			t.Fatalf("pagination accepted a missing or noncollection endpoint %s", path)
		}
	}
}

func TestFixtureDiscoveryRejectsUnrepresentablePaths(t *testing.T) {
	router := chi.NewRouter()
	router.Get("/api/go-resource/{id:[0-9]+}", func(http.ResponseWriter, *http.Request) {})
	values, err := BuildFixtureSet(Config{Router: router})
	if err == nil || values != nil || !strings.Contains(err.Error(), "unsupported constrained parameters") {
		t.Fatal("discovery silently broadened a constrained route")
	}
}

func TestResolveFixturesPathInMoleculeWorkspace(t *testing.T) {
	workspace := t.TempDir()
	start := filepath.Join(workspace, "molecule", "go", "testing", "mockserver")
	expected := filepath.Join(workspace, "mlcl", "templates", "apps", "go-articles", "api", "fixtures")
	for _, directory := range []string{start, expected} {
		if err := os.MkdirAll(directory, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if actual, err := ResolveFixturesPath("go-articles", start); err != nil || actual != expected {
		t.Fatalf("could not locate the canonical app fixtures: %v", err)
	}
	for _, name := range []string{"", "../go-articles", "go-absent"} {
		if path, err := ResolveFixturesPath(name, start); err == nil || path != "" {
			t.Fatalf("the resolver incorrectly accepted %q", name)
		}
	}
}

func TestWorkspaceFixtureDefaultsAndInitialStatesLive(t *testing.T) {
	workspace := t.TempDir()
	start := filepath.Join(workspace, "molecule", "go")
	fixtures := filepath.Join(workspace, "mlcl", "templates", "apps", "go-reports", "api", "fixtures")
	for _, directory := range []string{start, fixtures} {
		if err := os.MkdirAll(directory, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(fixtures, "go-articles.json"), []byte(`[{"id":"go-workspace"}]`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(start)
	config := Config{
		AppType:        "go-reports",
		EndpointStates: map[string]State{"GET /go-articles": {Name: Error, StatusCode: http.StatusServiceUnavailable}},
	}
	server, err := Start(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close(t.Context())
	client := &http.Client{Timeout: 2 * time.Second}
	check := func(path string, wantStatus int, wantBody string) {
		t.Helper()
		res, err := client.Get(server.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != wantStatus || string(body) != wantBody || res.Header.Get("X-Mock-Unmatched") != "" {
			t.Fatalf("workspace fixture returned HTTP %d with body %q", res.StatusCode, body)
		}
	}
	check("/api/go-articles?_state=success", 503, `{"error":"Internal server error"}`)
	server.ClearState(http.MethodGet, "/api/go-articles")
	check("/api/go-articles", 200, `[{"id":"go-workspace"}]`)

	config.EndpointStates["GET /api/go-articles"] = State{Name: Empty}
	if _, err := New(config); err == nil || !strings.Contains(err.Error(), "duplicate endpoint state") {
		t.Fatal("startup accepted duplicate aliases for the same fixture state")
	}
	config.EndpointStates = map[string]State{"GET /go-missing": {Name: Empty}}
	if _, err := New(config); err == nil || !strings.Contains(err.Error(), "unknown fixture") {
		t.Fatal("startup accepted an override for an unknown route")
	}
	if _, err := New(Config{AppType: "go-missing"}); err == nil {
		t.Fatal("startup accepted a mistyped app name with no available fixtures")
	}
}
