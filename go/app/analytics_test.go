package app

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	requestanalytics "github.com/molecule-dev/molecule/go/middleware/analytics"
)

type capturedAnalytics struct {
	events chan analytics.Event
}

func (c *capturedAnalytics) Track(_ context.Context, event analytics.Event) error {
	c.events <- event
	return nil
}
func (*capturedAnalytics) Identify(context.Context, analytics.User) error { return nil }
func (*capturedAnalytics) Page(context.Context, analytics.PageView) error { return nil }

func TestAppAnalyticsBinding(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-analytics.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	// New leaves the pool owned by its caller when construction fails.
	t.Cleanup(func() { _ = pool.Close() })
	config := Config{Database: pool, JWTSecret: strings.Repeat("a", 40), Resources: []Resource{},
		AnalyticsMiddleware: &requestanalytics.Config{}}
	if _, err := New(t.Context(), config); err == nil {
		t.Fatal("an analytics middleware was accepted without a provider")
	}
	provider := &capturedAnalytics{events: make(chan analytics.Event, 2)}
	config.Analytics = provider
	runtime, err := New(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	active, err := bond.Require[analytics.Provider](runtime.Registry(), analytics.Category)
	if err != nil || active != provider {
		t.Fatal("configured analytics registry key did not resolve")
	}
	if err := analytics.Group(t.Context(), active, "go-fixture", nil); !errors.Is(err, analytics.ErrGroupUnsupported) {
		t.Fatal("optional group support unexpectedly resolved")
	}
	if err := analytics.Reset(t.Context(), active); err != nil {
		t.Fatal("missing optional reset was treated as an error")
	}
	runtime.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/health/live", nil))
	response := httptest.NewRecorder()
	runtime.ServeHTTP(response, httptest.NewRequest("GET", "/go-missing?private=fixture", nil))
	if err := runtime.Close(); err != nil {
		t.Fatal(err)
	}
	if response.Code != http.StatusNotFound || len(provider.events) != 1 {
		t.Fatal("application shutdown did not drain its request metrics")
	}
	event := <-provider.events
	if event.Properties["status"] != http.StatusNotFound || event.Properties["path"] == "/go-missing" {
		t.Fatal("unmatched path leaked or had an incorrect status")
	}
}

func TestAppAnalyticsKeepsShareBearerPathsPrivate(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-share-analytics.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	t.Cleanup(func() { _ = pool.Close() })
	provider := &capturedAnalytics{events: make(chan analytics.Event, 4)}
	runtime, err := New(t.Context(), Config{Database: pool, JWTSecret: strings.Repeat("a", 40), Resources: []Resource{ResourceUser, ResourceShare},
		Analytics: provider, AnalyticsMiddleware: &requestanalytics.Config{IncludeRequestPath: true}})
	if err != nil {
		t.Fatal("could not open the Share request analytics fixture")
	}
	const fixtureSlug = "go-private-share-fixture"
	routes := []struct{ request, reported string }{
		{shareLinkResolvePath + fixtureSlug, shareLinkResolvePath + "{slug}"},
		{"/api" + shareLinkResolvePath + fixtureSlug, "/api" + shareLinkResolvePath + "{slug}"},
		{shareLinkResolvePath + fixtureSlug + "/go-unmatched", ""},
		{"/go-raw-path", "/go-raw-path"},
	}
	for _, route := range routes {
		response := httptest.NewRecorder()
		runtime.ServeHTTP(response, httptest.NewRequest("GET", route.request, nil))
		if response.Code != http.StatusNotFound {
			t.Fatal("request analytics changed share resolution or the error status")
		}
	}
	if err := runtime.Close(); err != nil || len(provider.events) != len(routes) {
		t.Fatal("application shutdown did not drain the share request metrics")
	}
	for _, route := range routes {
		if event := <-provider.events; event.Properties["path"] != route.reported {
			t.Fatal("request analytics did not redact a bearer path or changed a normal path")
		}
	}
}
