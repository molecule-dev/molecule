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
	"github.com/molecule-dev/molecule/go/core/logger"
	requestanalytics "github.com/molecule-dev/molecule/go/middleware/analytics"
)

type trackerFunc func(context.Context, analytics.Event) error

func (fn trackerFunc) Track(ctx context.Context, event analytics.Event) error { return fn(ctx, event) }

type logFunc func(logger.Level, string, []logger.Field)

func (fn logFunc) Log(_ context.Context, level logger.Level, message string, fields ...logger.Field) {
	fn(level, message, fields)
}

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

func TestRequestAnalyticsPathCompatibilityAndFailureIsolation(t *testing.T) {
	recorded := make(chan analytics.Event, 2)
	logged := make(chan string, 1)
	m, err := requestanalytics.New(trackerFunc(func(_ context.Context, event analytics.Event) error {
		recorded <- event
		if event.Properties["status"] == http.StatusAccepted {
			panic("go-private-tracker-failure")
		}
		return nil
	}), requestanalytics.Config{
		IncludeRequestPath: true, ExcludePaths: []string{"/go-excluded/{id}"},
		Logger: logFunc(func(level logger.Level, message string, fields []logger.Field) {
			if level != logger.Debug || len(fields) != 1 || fields[0].Value != "api.request" {
				t.Error("failure log included data beyond the event name")
			}
			logged <- message
			panic("go-private-logger-failure")
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Use(m.Wrap)
	routes := []struct {
		pattern, path string
		status        int
	}{
		{"/go-excluded/{id}", "/go-excluded/go-demo", http.StatusOK},
		{"/go-compat/{id}", "/go-compat/go-sample?go-private=query", http.StatusAccepted},
		{"/go-next/{id}", "/go-next/go-sample", http.StatusNoContent},
	}
	for _, route := range routes {
		router.Get(route.pattern, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(route.status) })
	}
	for _, route := range routes {
		response := httptest.NewRecorder()
		router.ServeHTTP(response, httptest.NewRequest("GET", route.path, nil))
		if response.Code != route.status {
			t.Fatal("analytics failure changed the HTTP response")
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if err := m.Shutdown(ctx); err != nil || m.Dropped() != 1 || len(recorded) != 2 || len(logged) != 1 {
		t.Fatal("a tracker or logger failure affected subsequent request analytics")
	}
	if message := <-logged; message != "api.request analytics track failed" {
		t.Fatal("debug log did not use the sanitized request failure message")
	}
	for _, path := range []string{"/go-compat/go-sample", "/go-next/go-sample"} {
		event := <-recorded
		if event.Properties["path"] != path {
			t.Fatal("request path compatibility lost the path or included the query string")
		}
	}
}
