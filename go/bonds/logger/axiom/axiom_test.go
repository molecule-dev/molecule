package axiom

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/logger"
)

type capture struct {
	mu    sync.Mutex
	lines []string
}

func (c *capture) Log(_ context.Context, _ logger.Level, message string, _ ...logger.Field) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lines = append(c.lines, message)
}

func TestAxiomLoggerProtocol(t *testing.T) {
	var receivedMu sync.Mutex
	var received []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/datasets/go-logs/ingest" || r.Method != "POST" || r.Header.Get("Authorization") != "Bearer go-axiom-key" ||
			r.Header.Get("Content-Type") != "application/x-ndjson" || r.Header.Get("X-Axiom-Org-Id") != "go-organization" {
			t.Error("Axiom did not receive the documented ingest authentication or format")
		}
		scan := bufio.NewScanner(r.Body)
		count := 0
		receivedMu.Lock()
		defer receivedMu.Unlock()
		for scan.Scan() {
			var entry map[string]any
			if err := json.Unmarshal(scan.Bytes(), &entry); err != nil {
				t.Error("invalid Axiom log entry")
			}
			received = append(received, entry)
			count++
		}
		fmt.Fprintf(w, `{"ingested":%d,"failed":0}`, count)
	}))
	defer server.Close()
	inner := &capture{}
	cfg := Config{IngestConfig: IngestConfig{Token: "go-axiom-key", Dataset: "go-logs", Organization: "go-organization", Endpoint: server.URL,
		Service: "go-service", Environment: "go-test", Region: "go-region", Version: "go-release", FlushInterval: time.Hour}, Inner: inner, Minimum: logger.Warn,
		Clock: func() time.Time { return time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC) }}
	provider, err := New(cfg)
	if err != nil || !provider.Enabled() {
		t.Fatal("could not initialize Axiom ingest")
	}
	provider.Log(t.Context(), logger.Debug, "go-debug-local")
	provider.Log(t.Context(), logger.Warn, "go-warning", logger.Field{Key: "go-id", Value: 7})
	if err := provider.Flush(t.Context()); err != nil || provider.Stats().Sent != 1 || len(inner.lines) != 2 {
		t.Fatal("Axiom threshold changed the inner log stream or acknowledgements")
	}
	if err := provider.Shutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
	provider.Log(t.Context(), logger.Error, "go-local-after-shutdown")
	if len(inner.lines) != 3 || provider.Stats().Pending != 0 {
		t.Fatal("Axiom shutdown did not preserve the configured local logger")
	}
	cfg.Fields = ObjectFields
	other, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	other.Log(t.Context(), logger.Error, "go-error", logger.Field{Key: "go-id", Value: 9})
	if err := other.Shutdown(t.Context()); err != nil || other.Stats().Sent != 1 {
		t.Fatal("shutdown did not drain object-mode fields")
	}
	receivedMu.Lock()
	defer receivedMu.Unlock()
	if len(received) != 2 || received[0]["kind"] != "log" || received[0]["level"] != "warn" || received[0]["message"] != "go-warning" ||
		received[0]["fields"] != `{"go-id":7}` || received[0]["service"] != "go-service" || received[0]["env"] != "go-test" ||
		received[0]["_time"] != "2026-12-07T12:00:00.000Z" || received[1]["level"] != "error" {
		t.Fatal("Axiom logger did not preserve structured log fields and severity")
	}
	if fields, ok := received[1]["fields"].(map[string]any); !ok || fields["go-id"] != float64(9) {
		t.Fatal("object-mode fields were encoded as a string")
	}
}

func TestAxiomDisabledLogger(t *testing.T) {
	t.Setenv("AXIOM_TOKEN", "")
	t.Setenv("AXIOM_DATASET", "")
	inner := &capture{}
	provider, err := New(Config{Inner: inner})
	if err != nil || provider.Enabled() {
		t.Fatal("unconfigured Axiom sink should remain disabled")
	}
	provider.Log(t.Context(), logger.Info, "go-local")
	if len(inner.lines) != 1 || provider.Flush(t.Context()) != nil || provider.Shutdown(t.Context()) != nil {
		t.Fatal("disabled sink interfered with local logging")
	}
}

type fixtureError struct{}

func (fixtureError) Error() string      { return "go-record failure" }
func (fixtureError) StackTrace() string { return "go-log source" }
func (fixtureError) Unwrap() error      { return errors.New("go-dependency failure") }

func TestAxiomMixedLogArgumentsAndSafeFields(t *testing.T) {
	for _, mode := range []FieldsMode{JSONFields, ObjectFields} {
		t.Run(string(mode), func(t *testing.T) {
			received := make(chan map[string]any, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var payload map[string]any
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
					t.Error("Axiom received an invalid log entry")
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				received <- payload
				_, _ = fmt.Fprint(w, `{"ingested":1,"failed":0}`)
			}))
			t.Cleanup(server.Close)
			const session = "go-axiom-fixture-opaque"
			cfg := Config{IngestConfig: IngestConfig{Token: session, Dataset: "go-structured-logs", Endpoint: server.URL,
				FlushInterval: time.Hour}, SuppressConsole: true, Fields: mode}
			provider, err := New(cfg)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(fmt.Sprintf("%+v %#v %+v %#v", cfg, cfg, provider, provider), session) {
				t.Fatal("formatting an Axiom logger exposed its authorization setting")
			}
			cycle := map[string]any{}
			cycle["self"] = cycle
			provider.LogArgs(t.Context(), logger.Warn, "go-request", 42, true,
				map[string]any{"go-retries": 2}, analytics.Properties{"go-retries": 3, "go-circular": cycle, "go-large": big.NewInt(1 << 62)},
				fixtureError{}, []string{"go-extra"})
			if err := provider.Shutdown(t.Context()); err != nil || provider.Stats().Sent != 1 {
				t.Fatal("Axiom failed to drain the structured event")
			}
			log := <-received
			if log["message"] != "go-request 42 true" {
				t.Fatal("mixed scalar arguments did not become one message")
			}
			var fields map[string]any
			if mode == JSONFields {
				encoded, _ := log["fields"].(string)
				if err := json.Unmarshal([]byte(encoded), &fields); err != nil {
					t.Fatal("Axiom JSON fields were lost or left unsafe for ingestion")
				}
			} else {
				fields, _ = log["fields"].(map[string]any)
			}
			failure, _ := fields["error"].(map[string]any)
			cause, _ := failure["cause"].(map[string]any)
			circular, _ := fields["go-circular"].(map[string]any)
			args, _ := fields["args"].([]any)
			if failure["name"] != "Error" || failure["message"] != "go-record failure" || failure["stack"] != "go-log source" ||
				cause["message"] != "go-dependency failure" || fields["go-retries"] != 3.0 || fields["go-large"] != "4611686018427387904" ||
				circular["self"] != "[Circular]" || len(args) != 1 {
				t.Fatalf("Axiom %s mode did not preserve structured fields", mode)
			}
		})
	}
	single := errors.New("go single failure")
	other := errors.New("go other failure")
	if message, fields := SplitLogArgs(single); message != "go single failure" || fields["error"] != single {
		t.Fatal("error-only log message could not be rendered")
	}
	if message, fields := SplitLogArgs(single, other); message != "" || len(fields["errors"].([]error)) != 2 {
		t.Fatal("multiple errors lost their separate entries")
	}
	t.Setenv("AXIOM_TOKEN", "go-axiom-environment-fixture")
	t.Setenv("AXIOM_DATASET", "go-disabled-logs")
	provider, err := New(Config{DisableIngest: true, SuppressConsole: true})
	if err != nil || provider.Enabled() || provider.Shutdown(t.Context()) != nil {
		t.Fatal("explicit ingest disable did not override environment configuration")
	}
}

func TestAxiomLoggerLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AXIOM_LOGGER") != "1" || os.Getenv("AXIOM_TOKEN") == "" || os.Getenv("AXIOM_DATASET") == "" {
		t.Skip("requires an opted-in Axiom token and test dataset")
	}
	provider, err := New(Config{SuppressConsole: true, IngestConfig: IngestConfig{Service: "go-logger-contract", FlushInterval: time.Hour}})
	if err != nil || !provider.Enabled() {
		t.Fatal("could not initialize the configured Axiom ingest endpoint")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	defer provider.Shutdown(ctx)
	provider.Log(ctx, logger.Info, "go-logger-live-verification", logger.Field{Key: "go-run", Value: "go-logger-" + strings.ToLower(rand.Text())})
	if err := provider.Flush(ctx); err != nil || provider.Stats().Sent != 1 || provider.Stats().Dropped != 0 {
		t.Fatalf("Axiom did not acknowledge the isolated log: %v", err)
	}
}
