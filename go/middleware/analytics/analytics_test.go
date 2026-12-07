package requestanalytics_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/analytics"
	requestanalytics "github.com/molecule-dev/molecule/go/middleware/analytics"
)

type trackerFunc func(context.Context, analytics.Event) error

func (fn trackerFunc) Track(ctx context.Context, event analytics.Event) error { return fn(ctx, event) }

func TestRequestAnalyticsContract(t *testing.T) {
	recorded := make(chan analytics.Event, 2)
	m, err := requestanalytics.New(trackerFunc(func(ctx context.Context, event analytics.Event) error {
		if ctx.Err() != nil {
			t.Error("analytics send lost its lifecycle context")
		}
		recorded <- event
		return nil
	}), requestanalytics.Config{})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Use(m.Wrap)
	router.Get("/health/ready", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	router.Post("/go-route/{id}", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusCreated) })
	router.Get("/go-empty", func(http.ResponseWriter, *http.Request) {})
	for _, path := range []struct{ method, address string }{
		{"GET", "/health/ready"}, {"POST", "/go-route/private-id?secret=private-query"}, {"GET", "/go-empty"},
	} {
		request := httptest.NewRequest(path.method, path.address, nil)
		request.Header.Set("Authorization", "Bearer private-fixture")
		request.Header.Set("Cookie", "session=private-cookie")
		ctx, cancel := context.WithCancel(request.Context())
		router.ServeHTTP(httptest.NewRecorder(), request.WithContext(ctx))
		cancel()
	}
	if err := m.Shutdown(t.Context()); err != nil || len(recorded) != 2 {
		t.Fatal("request analytics did not drain two non-health events")
	}
	first, second := <-recorded, <-recorded
	if first.Name != "api.request" || len(first.Properties) != 4 || first.Properties["path"] != "/go-route/{id}" ||
		first.Properties["method"] != "POST" || first.Properties["status"] != http.StatusCreated || first.Properties["duration_ms"] == nil {
		t.Fatal("request properties did not preserve the route pattern, status and elapsed time")
	}
	if second.Properties["status"] != http.StatusOK || second.Properties["path"] != "/go-empty" {
		t.Fatal("implicit HTTP 200 response was not counted")
	}
}

func TestRequestAnalyticsQueueAndCancellation(t *testing.T) {
	entered, exited := make(chan struct{}), make(chan struct{})
	m, err := requestanalytics.New(trackerFunc(func(ctx context.Context, _ analytics.Event) error {
		close(entered)
		<-ctx.Done()
		close(exited)
		return ctx.Err()
	}), requestanalytics.Config{QueueSize: 1, SendTimeout: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	handler := m.Wrap(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusAccepted) }))
	call := func() {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest("GET", "/go-test", nil))
		if response.Code != http.StatusAccepted {
			t.Error("analytics queue changed the HTTP response")
		}
	}
	call()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("analytics sender did not start")
	}
	call()
	call()
	if m.Dropped() != 1 {
		t.Fatal("saturated queue did not drop one new event")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Millisecond)
	defer cancel()
	if err := m.Shutdown(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("shutdown ignored its deadline")
	}
	select {
	case <-exited:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown did not cancel the stalled send")
	}
	if err := m.Shutdown(t.Context()); err != nil || m.Dropped() != 3 {
		t.Fatal("analytics shutdown left an event queued")
	}
}
