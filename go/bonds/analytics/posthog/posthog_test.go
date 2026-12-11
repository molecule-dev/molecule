package posthog

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/analytics"
)

func TestPostHogCredentialScopeAndRedaction(t *testing.T) {
	const token = "go-synthetic-posthog-key"
	t.Setenv("POSTHOG_API_KEY", token)
	t.Setenv("POSTHOG_HOST", "")
	var calls atomic.Int32
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var body struct {
			Key   string            `json:"api_key"`
			Batch []json.RawMessage `json:"batch"`
		}
		if r.Method != http.MethodPost || r.URL.Path != "/batch/" || json.NewDecoder(r.Body).Decode(&body) != nil || body.Key != token || len(body.Batch) != 1 {
			t.Error("analytics fixture received an unexpected ingestion request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer origin.Close()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	const eventName = "go-test-scoped-analytics"
	event := analytics.Event{Name: eventName, UserID: "go-test-actor"}
	unbound, err := NewFromEnv(Config{Host: origin.URL, Logger: logger})
	if err != nil || unbound.Track(t.Context(), event) != nil || unbound.Flush(t.Context()) != nil || calls.Load() != 0 {
		t.Fatal("an alternate host inherited the ambient project key")
	}
	t.Setenv("POSTHOG_HOST", origin.URL)
	configured, err := NewFromEnv(Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer configured.Shutdown(t.Context())
	if err := configured.Track(t.Context(), event); err != nil {
		t.Fatal(err)
	}
	if err := configured.Flush(t.Context()); err != nil || calls.Load() != 1 {
		t.Fatal("the configured endpoint did not receive the scoped project event")
	}
	config := Config{APIKey: token}
	data, err := json.Marshal(config)
	if err != nil || strings.Contains(string(data), token) || strings.Contains(fmt.Sprintf("%+v %#v %+v %#v", config, config, configured, configured), token) {
		t.Fatal("PostHog configuration or provider diagnostics exposed the key")
	}
}

func TestPostHogBoundedSynchronousIngestion(t *testing.T) {
	var calls atomic.Int32
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer origin.Close()
	provider, err := New(Config{APIKey: "go-test-posthog", Host: origin.URL})
	if err != nil {
		t.Fatal(err)
	}
	event := analytics.Event{Name: "go-test-event", UserID: "go-actor"}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := provider.Track(ctx, event); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled ingest returned %v", err)
	}
	event.Properties = analytics.Properties{"go-field": strings.Repeat("x", maxBatchBytes)}
	if err := provider.Track(t.Context(), event); !errors.Is(err, ErrEventTooLarge) || calls.Load() != 0 {
		t.Fatal("an oversized or canceled event reached the provider")
	}
}
