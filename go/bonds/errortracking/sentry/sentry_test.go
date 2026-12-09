package sentry

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/errortracking"
)

func TestSentryConfigurationRedactsCredentials(t *testing.T) {
	const dsn = "https://go-synthetic-key@example.test/17"
	t.Setenv("SENTRY_DSN", dsn)
	t.Setenv("SENTRY_ENVIRONMENT", "")
	t.Setenv("NODE_ENV", "go-local")
	t.Setenv("SENTRY_TRACES_SAMPLE_RATE", "0.25")
	config := ConfigFromEnv()
	if config.DSN != dsn || config.Environment != "go-local" || config.TracesSampleRate != .25 {
		t.Fatal("Sentry ignored its configuration or environment fallback")
	}
	provider, err := New(config)
	if err != nil {
		t.Fatal("Sentry rejected the configured destination")
	}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), "go-synthetic-key") ||
		strings.Contains(fmt.Sprintf("%v %#v %v %#v", config, config, provider, provider), "go-synthetic-key") {
		t.Fatal("Sentry credentials appeared in configuration or provider diagnostics")
	}
	t.Setenv("SENTRY_ENVIRONMENT", "go-staging")
	t.Setenv("SENTRY_TRACES_SAMPLE_RATE", "NaN")
	if current := ConfigFromEnv(); current.Environment != "go-staging" || current.TracesSampleRate != 0 {
		t.Fatal("Sentry ignored an explicit environment or enabled tracing with an invalid rate")
	}
	if _, err := New(Config{DSN: "http://go-synthetic-key@example.test/17"}); err == nil || strings.Contains(err.Error(), "go-synthetic-key") {
		t.Fatal("Sentry accepted a public cleartext endpoint or exposed its credentials")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 3 || definitions[0].Key != "SENTRY_DSN" || definitions[0].HelpURL == "" ||
		definitions[1].Required == nil || *definitions[1].Required || definitions[2].Required == nil || *definitions[2].Required {
		t.Fatal("Sentry did not declare the ingestion key and optional settings")
	}
}

func TestSentryDoesNotRedirectEnvelopes(t *testing.T) {
	var posted, followed atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		followed.Add(1)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer target.Close()
	ingest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/17/envelope/" {
			t.Error("Sentry used an unexpected method or route")
		}
		posted.Add(1)
		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	}))
	defer ingest.Close()
	dsn := strings.Replace(ingest.URL, "http://", "http://go-fixture@", 1) + "/17"
	provider, err := New(Config{DSN: dsn, HTTPClient: ingest.Client()})
	if err != nil {
		t.Fatal(err)
	}
	id := provider.CaptureMessage(t.Context(), "go-redirect-fixture", errortracking.Info, errortracking.Context{})
	if id == "" || !provider.Flush(t.Context()) || posted.Load() != 1 || followed.Load() != 0 {
		t.Fatal("Sentry either lost the configured delivery or followed a redirect")
	}
}
