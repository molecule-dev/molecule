package conformance_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/analytics/axiom"
	analyticshttp "github.com/molecule-dev/molecule/go/bonds/analytics/http"
	"github.com/molecule-dev/molecule/go/bonds/analytics/mixpanel"
	"github.com/molecule-dev/molecule/go/bonds/analytics/posthog"
	"github.com/molecule-dev/molecule/go/core/analytics"
)

func TestAnalyticsHTTPProtocol(t *testing.T) {
	t.Setenv("MOLECULE_ANALYTICS_URL", "")
	payloads := make(chan map[string]any, 4)
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload map[string]any
		if r.Method != http.MethodPost || r.URL.Path != "/go-analytics/" || r.URL.Query().Get("scope") != "fixtures" ||
			json.NewDecoder(r.Body).Decode(&payload) != nil {
			t.Error("analytics HTTP request used an unexpected method, route or payload")
		}
		payloads <- payload
		http.Error(w, "upstream private body", http.StatusServiceUnavailable)
	}))
	defer stub.Close()
	var observed atomic.Int32
	provider, err := analyticshttp.New(analyticshttp.Config{URL: stub.URL + "/go-analytics/?scope=fixtures", Source: "go-contract", OnError: func(err error) {
		if !strings.Contains(err.Error(), "503") || strings.Contains(err.Error(), "private") {
			t.Error("HTTP observer received an unsanitized or incomplete error")
		}
		observed.Add(1)
	}})
	if err != nil {
		t.Fatal(err)
	}
	sendAll(t, provider)
	for _, kind := range []string{"identify", "track", "page", "group"} {
		select {
		case item := <-payloads:
			if item["kind"] != kind || item["source"] != "go-contract" || item["event"] == nil {
				t.Fatal("analytics HTTP data did not match its wire envelope")
			}
			at, _ := item["sentAt"].(string)
			if _, err := time.Parse(time.RFC3339, at); err != nil {
				t.Fatal("analytics HTTP payload is missing a timestamp")
			}
		default:
			t.Fatalf("no analytics HTTP request for %s", kind)
		}
	}
	if observed.Load() != 4 {
		t.Fatal("analytics HTTP failures were not delivered to the observer")
	}
	disabled, err := analyticshttp.New(analyticshttp.Config{})
	if err != nil || disabled.Track(t.Context(), analytics.Event{Name: "go-disabled"}) != nil {
		t.Fatal("unconfigured HTTP analytics was not disabled")
	}
	if _, err := analyticshttp.New(analyticshttp.Config{URL: "http://example.test/analytics"}); err == nil {
		t.Fatal("plaintext remote telemetry was accepted")
	}
}

func TestAnalyticsHTTPEndpointDefaultsAndObserverIsolation(t *testing.T) {
	var calls atomic.Int32
	requests := make(chan map[string]any, 3)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error("could not decode analytics event")
		}
		requests <- body
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer server.Close()
	t.Setenv("MOLECULE_ANALYTICS_URL", server.URL)
	provider, err := analyticshttp.New(analyticshttp.Config{OnError: func(error) { panic("go-observer-fixture") }})
	if err != nil {
		t.Fatal("environment endpoint could not configure analytics")
	}
	date := time.Date(2026, 12, 7, 10, 0, 0, 0, time.FixedZone("go-zone", 3600))
	if err := provider.Track(t.Context(), analytics.Event{Name: "go-event", Timestamp: date}); err != nil || calls.Load() != 1 {
		t.Fatal("observer failure escaped the best-effort analytics dispatch")
	}
	tracked := <-requests
	event, _ := tracked["event"].(map[string]any)
	if tracked["source"] != "unknown" || event["timestamp"] != "2026-12-07T09:00:00.000Z" || event["name"] != "go-event" {
		t.Fatal("event timestamp or default source differed from the TypeScript wire format")
	}
	if err := provider.Group(t.Context(), "go-group", analytics.Properties{}); err != nil || calls.Load() != 2 {
		t.Fatal("explicit group traits could not be sent")
	}
	group := <-requests
	fields, _ := group["event"].(map[string]any)
	if traits, ok := fields["traits"].(map[string]any); !ok || len(traits) != 0 {
		t.Fatal("an explicit empty group traits object was dropped")
	}
	disabled, err := analyticshttp.New(analyticshttp.Config{Disabled: true})
	if err != nil || disabled.Track(t.Context(), analytics.Event{Name: "go-disabled"}) != nil || calls.Load() != 2 {
		t.Fatal("explicit disable did not override the environment endpoint")
	}
}

func TestPostHogProtocol(t *testing.T) {
	events := make(chan map[string]any, 4)
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Key   string           `json:"api_key"`
			Batch []map[string]any `json:"batch"`
		}
		if r.Method != "POST" || r.URL.Path != "/batch/" || json.NewDecoder(r.Body).Decode(&payload) != nil ||
			payload.Key != "go-local-key" || len(payload.Batch) != 1 {
			t.Error("PostHog wire contract did not match")
			w.WriteHeader(400)
			return
		}
		events <- payload.Batch[0]
		_, _ = io.WriteString(w, `{"status":"ok"}`)
	}))
	defer stub.Close()
	provider, err := posthog.New(posthog.Config{Host: stub.URL, APIKey: "go-local-key", GroupType: "workspace"})
	if err != nil {
		t.Fatal(err)
	}
	sendAll(t, provider)
	for _, expect := range []struct {
		event, id, prop string
	}{{"$identify", "go-person", "$set"}, {"go-fixture", "go-anonymous", "tag"},
		{"$pageview", "go-person", "$pathname"}, {"$groupidentify", "$workspace_go-team", "$group_set"}} {
		select {
		case item := <-events:
			props, _ := item["properties"].(map[string]any)
			if item["event"] != expect.event || props["distinct_id"] != expect.id || props[expect.prop] == nil {
				t.Fatalf("PostHog did not receive expected event %s", expect.event)
			}
			if expect.event == "go-fixture" && item["timestamp"] != "2026-01-02T03:04:05.000Z" {
				t.Fatal("PostHog timestamp was not retained")
			}
		default:
			t.Fatalf("PostHog request %s did not arrive", expect.event)
		}
	}
}

func TestPostHogBatchLifecycle(t *testing.T) {
	type captured struct {
		Event      string               `json:"event"`
		Properties analytics.Properties `json:"properties"`
		UUID       string               `json:"uuid"`
	}
	requests := make(chan []captured, 3)
	var attempts atomic.Int32
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Key   string     `json:"api_key"`
			Batch []captured `json:"batch"`
		}
		if r.URL.Path != "/batch/" || r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&payload) != nil || payload.Key != "go-posthog-batch-key" {
			t.Error("batched PostHog request did not match its wire contract")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		requests <- payload.Batch
		if attempts.Add(1) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	defer stub.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	provider, err := posthog.New(posthog.Config{Host: stub.URL, APIKey: "go-posthog-batch-key", FlushAt: 2, FlushInterval: time.Hour})
	if err != nil {
		t.Fatal("could not configure queued PostHog ingestion")
	}
	defer provider.Shutdown(ctx)
	inner := map[string]any{"value": "go-original"}
	if err := provider.Track(ctx, analytics.Event{Name: "go-first", AnonymousID: "go-anonymous", Properties: analytics.Properties{"nested": inner}}); err != nil {
		t.Fatal("could not enqueue the first event")
	}
	inner["value"] = "go-mutated"
	select {
	case <-requests:
		t.Fatal("PostHog delivered before the configured threshold")
	default:
	}
	if err := provider.Track(ctx, analytics.Event{Name: "go-second"}); err != nil {
		t.Fatal("could not reach the PostHog batch threshold")
	}
	await := func() []captured {
		t.Helper()
		select {
		case batch := <-requests:
			return batch
		case <-ctx.Done():
			t.Fatal("timed out waiting for queued PostHog events")
			return nil
		}
	}
	first := await()
	if len(first) != 2 || first[0].Event != "go-first" || first[1].Event != "go-second" || first[0].UUID == "" {
		t.Fatal("batch lost FIFO order, threshold size or event identity")
	}
	nested, _ := first[0].Properties["nested"].(map[string]any)
	if nested["value"] != "go-original" || first[1].Properties["distinct_id"] != "anonymous" {
		t.Fatal("asynchronous capture did not freeze properties or apply the anonymous fallback")
	}
	if err := analytics.Flush(ctx, provider); err != nil {
		t.Fatal("flushing did not retry the retained failed batch")
	}
	resend := await()
	if len(resend) != 2 || resend[0].UUID != first[0].UUID || resend[1].UUID != first[1].UUID {
		t.Fatal("retries replaced event identities")
	}
	if err := analytics.Reset(ctx, provider); err != nil {
		t.Fatal("server-side reset was not a no-op")
	}
	if err := provider.Track(ctx, analytics.Event{Name: "go-final"}); err != nil || provider.Shutdown(ctx) != nil {
		t.Fatal("shutdown did not flush the last event")
	}
	if last := await(); len(last) != 1 || last[0].Event != "go-final" {
		t.Fatal("shutdown did not drain exactly the pending event")
	}
	if err := provider.Track(ctx, analytics.Event{Name: "go-too-late"}); !errors.Is(err, posthog.ErrClosed) {
		t.Fatal("closed batch lifecycle still accepted new events")
	}
}

func TestPostHogEnvironmentAndTimer(t *testing.T) {
	t.Setenv("POSTHOG_API_KEY", "")
	t.Setenv("POSTHOG_HOST", "")
	t.Setenv("POSTHOG_GROUP_TYPE", "")
	var messages bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&messages, nil))
	disabled, err := posthog.NewFromEnv(posthog.Config{Logger: logger})
	if err != nil || disabled.Track(t.Context(), analytics.Event{}) != nil || disabled.Flush(t.Context()) != nil ||
		disabled.Shutdown(t.Context()) != nil || strings.Count(messages.String(), "POSTHOG_API_KEY") != 1 {
		t.Fatal("unconfigured PostHog did not provide a no-op and an actionable warning")
	}
	requests := make(chan map[string]any, 1)
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Key   string           `json:"api_key"`
			Batch []map[string]any `json:"batch"`
		}
		if json.NewDecoder(r.Body).Decode(&payload) != nil || payload.Key != "go-environment-posthog" || len(payload.Batch) != 1 {
			t.Error("environment PostHog configuration produced an unexpected batch")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		requests <- payload.Batch[0]
	}))
	defer stub.Close()
	t.Setenv("POSTHOG_API_KEY", "go-environment-posthog")
	t.Setenv("POSTHOG_HOST", stub.URL)
	t.Setenv("POSTHOG_GROUP_TYPE", "workspace")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	provider, err := posthog.NewFromEnv(posthog.Config{FlushInterval: 15 * time.Millisecond})
	if err != nil {
		t.Fatal("could not use PostHog environment settings")
	}
	defer provider.Shutdown(ctx)
	if err := provider.Group(ctx, "go-timer-team", nil); err != nil {
		t.Fatal("could not queue a timer-flushed group event")
	}
	select {
	case event := <-requests:
		props, _ := event["properties"].(map[string]any)
		if event["event"] != "$groupidentify" || props["$group_type"] != "workspace" || props["$group_key"] != "go-timer-team" {
			t.Fatal("the timer-flushed event lost the configured group dimension")
		}
	case <-ctx.Done():
		t.Fatal("PostHog timer did not deliver a partially filled batch")
	}
}

func TestMixpanelProtocol(t *testing.T) {
	type incoming struct {
		Path string
		Data map[string]any
	}
	requests := make(chan incoming, 5)
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var items []map[string]any
		if r.Method != "POST" || r.URL.Query().Get("verbose") != "1" || r.URL.Query().Get("ip") != "0" || json.NewDecoder(r.Body).Decode(&items) != nil || len(items) != 1 {
			t.Error("Mixpanel wire contract did not match")
			w.WriteHeader(400)
			return
		}
		requests <- incoming{r.URL.Path, items[0]}
		if items[0]["event"] == "go-rejected" {
			_, _ = io.WriteString(w, `{"status":0,"error":"private vendor response"}`)
			return
		}
		_, _ = io.WriteString(w, `{"status":1}`)
	}))
	defer stub.Close()
	provider, err := mixpanel.New(mixpanel.Config{Endpoint: stub.URL, Token: "go-local-token", GroupType: "workspace"})
	if err != nil {
		t.Fatal(err)
	}
	sendAll(t, provider)
	for _, path := range []string{"/engage", "/track", "/track", "/groups"} {
		select {
		case request := <-requests:
			if path != request.Path {
				t.Fatalf("expected Mixpanel request %s", path)
			}
			data := request.Data
			switch path {
			case "/engage":
				if data["$distinct_id"] != "go-person" || data["$token"] != "go-local-token" || data["$set"] == nil {
					t.Fatal("Mixpanel user identity was lost")
				}
			case "/track":
				property, _ := data["properties"].(map[string]any)
				if property["token"] != "go-local-token" || property["distinct_id"] == nil {
					t.Fatal("Mixpanel event identity was lost")
				}
				if data["event"] == "go-fixture" && property["time"] != float64(time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC).Unix()) {
					t.Fatal("Mixpanel event timestamp was not in seconds")
				}
			case "/groups":
				if data["$group_key"] != "workspace" || data["$group_id"] != "go-team" || data["$token"] != "go-local-token" {
					t.Fatal("Mixpanel group identity was lost")
				}
			}
		default:
			t.Fatalf("Mixpanel request %s did not arrive", path)
		}
	}
	if err := provider.Track(t.Context(), analytics.Event{Name: "go-rejected"}); err == nil || strings.Contains(err.Error(), "private") {
		t.Fatal("Mixpanel rejection was lost or exposed the raw body")
	}
}

func TestMixpanelConfigurationAndDirectClient(t *testing.T) {
	t.Setenv("MIXPANEL_TOKEN", "")
	t.Setenv("MIXPANEL_HOST", "")
	t.Setenv("MIXPANEL_GROUP_TYPE", "")
	var messages bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&messages, &slog.HandlerOptions{Level: slog.LevelDebug}))
	provider, err := mixpanel.NewFromEnv(mixpanel.Config{Logger: logger})
	if err != nil {
		t.Fatal("missing analytics credentials prevented provider startup")
	}
	sendAll(t, provider)
	if err := analytics.Flush(t.Context(), provider); err != nil || strings.Count(messages.String(), "MIXPANEL_TOKEN") != 1 {
		t.Fatal("disabled provider did not return a single actionable configuration warning")
	}
	_, err = mixpanel.NewClient(mixpanel.Config{})
	var configFailure interface {
		StatusCode() int
		ErrorKey() string
	}
	if !errors.As(err, &configFailure) || configFailure.StatusCode() != 503 || configFailure.ErrorKey() != "config.notConfigured" {
		t.Fatal("the direct Mixpanel client did not return its tagged configuration error")
	}
	requests := make(chan map[string]any, 2)
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var items []map[string]any
		if r.URL.Path != "/groups" || json.NewDecoder(r.Body).Decode(&items) != nil || len(items) != 1 {
			t.Error("group profile request did not match the Mixpanel protocol")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		requests <- items[0]
		_, _ = io.WriteString(w, "1")
	}))
	defer stub.Close()
	t.Setenv("MIXPANEL_TOKEN", "go-synthetic-mixpanel-token")
	t.Setenv("MIXPANEL_HOST", stub.URL)
	t.Setenv("MIXPANEL_GROUP_TYPE", "workspace")
	client, err := mixpanel.NewClient(mixpanel.Config{Debug: true, Logger: logger})
	if err != nil {
		t.Fatal("the direct client did not use deployment configuration")
	}
	if err := client.Group(t.Context(), "go-private-group-id", nil); err != nil {
		t.Fatal("the configured default group could not be set")
	}
	if err := client.SetGroup(t.Context(), "team", "go-private-group-id", analytics.Properties{"credit": 12}); err != nil {
		t.Fatal("the explicit group dimension could not be set")
	}
	for _, expected := range []struct {
		Dimension string
		Size      int
	}{{"workspace", 0}, {"team", 1}} {
		request := <-requests
		traits, ok := request["$set"].(map[string]any)
		if !ok || len(traits) != expected.Size || request["$group_key"] != expected.Dimension || request["$token"] != "go-synthetic-mixpanel-token" {
			t.Fatal("group request dropped the configured token, scope or traits")
		}
	}
	logs := messages.String()
	if !strings.Contains(logs, "Mixpanel ingestion") || strings.Contains(logs, "go-private") || strings.Contains(logs, "go-synthetic") {
		t.Fatal("debug logging did not isolate delivery diagnostics from request data")
	}
}

func TestAxiomProtocolAndQueue(t *testing.T) {
	var attempts atomic.Int32
	delivered := make(chan []map[string]any, 2)
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/ingest/go-fixtures" || r.Method != "POST" || r.Header.Get("Authorization") != "Bearer go-fixture-token" ||
			r.Header.Get("X-Axiom-Org-Id") != "go-test-org" || r.Header.Get("Content-Type") != "application/x-ndjson" {
			t.Error("Axiom request did not match edge ingest protocol")
		}
		if attempts.Add(1) == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(429)
			return
		}
		scanner := bufio.NewScanner(r.Body)
		var events []map[string]any
		for scanner.Scan() {
			var data map[string]any
			if json.Unmarshal(scanner.Bytes(), &data) != nil {
				t.Error("Axiom ingest line was not valid JSON")
			}
			events = append(events, data)
		}
		delivered <- events
		if len(events) == 4 {
			_, _ = io.WriteString(w, `{"ingested":3,"failed":1}`)
		} else {
			_, _ = io.WriteString(w, `{"ingested":1,"failed":0}`)
		}
	}))
	defer stub.Close()
	provider, err := axiom.New(axiom.Config{EdgeURL: stub.URL, Token: "go-fixture-token", Dataset: "go-fixtures", Organization: "go-test-org",
		Service: "go-fixtures", MaxBatchEvents: 10, MaxQueueEvents: 4, FlushInterval: time.Hour,
	})
	if err != nil || !provider.Enabled() {
		t.Fatal("configured Axiom provider did not start")
	}
	t.Cleanup(func() { _ = provider.Shutdown(context.Background()) })
	sendAll(t, provider)
	_ = provider.Track(t.Context(), analytics.Event{Name: "go-overflow"})
	if stats := provider.Stats(); stats.Queued != 4 || stats.Dropped != 1 {
		t.Fatal("Axiom queue did not drop the newest event at capacity")
	}
	if err := analytics.Flush(t.Context(), provider); err == nil {
		t.Fatal("Axiom partial rejection was not reported")
	}
	var events []map[string]any
	select {
	case events = <-delivered:
	case <-time.After(time.Second):
		t.Fatal("Axiom never reached the accepting endpoint")
	}
	if attempts.Load() != 2 || len(events) != 4 || provider.Stats().Sent != 3 || provider.Stats().Dropped != 2 {
		t.Fatal("Axiom retry or per-event acknowledgement counters differed")
	}
	for i, kind := range []string{"identify", "track", "page", "group"} {
		if events[i]["kind"] != kind || events[i]["service"] != "go-fixtures" || events[i]["_time"] == nil {
			t.Fatal("Axiom wire data is missing stamped fields")
		}
	}
	_ = provider.Track(t.Context(), analytics.Event{Name: "go-before-shutdown"})
	if err := provider.Shutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
	_ = provider.Track(t.Context(), analytics.Event{Name: "go-after-shutdown"})
	if stats := provider.Stats(); stats.Pending != 0 || stats.Sent != 4 || stats.Dropped != 3 {
		t.Fatal("Axiom shutdown did not finish draining and reject new events")
	}
}

func TestAxiomDirectIngesterAndUtilities(t *testing.T) {
	for _, key := range []string{"AXIOM_TOKEN", "AXIOM_DATASET", "AXIOM_ORG_ID", "AXIOM_EDGE_URL", "NODE_ENV"} {
		t.Setenv(key, "")
	}
	disabled, err := axiom.NewIngesterFromEnv(axiom.Config{})
	if err != nil || disabled.Enabled() || disabled.Dataset() != "" {
		t.Fatal("missing configuration did not disable the direct Axiom client")
	}
	disabled.Ingest(analytics.Properties{"event": "go-disabled-event"})
	if disabled.Flush(t.Context()) != nil || disabled.Shutdown(t.Context()) != nil || disabled.Stats() != (axiom.Stats{}) {
		t.Fatal("disabled ingestion changed its counters or returned an error")
	}
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	for _, fixture := range []struct {
		value string
		wait  time.Duration
	}{
		{" 0.125 ", 125 * time.Millisecond}, {"7200", time.Minute}, {"0", 0},
		{now.Add(2 * time.Second).Format(http.TimeFormat), 2 * time.Second}, {now.Add(-time.Hour).Format(http.TimeFormat), 0},
	} {
		if delay := axiom.RetryAfter(fixture.value, now); delay == nil || *delay != fixture.wait {
			t.Fatal("Axiom Retry-After discarded a fractional, dated or capped delay")
		}
	}
	if axiom.RetryAfter("go-invalid-header", now) != nil || axiom.RetryAfter("", now) != nil {
		t.Fatal("unreadable Retry-After was treated as a delay")
	}
	const dataset = "go-fixtures/+"
	if direct := axiom.IngestURL(dataset, ""); direct != axiom.DefaultAPIURL+"/v1/datasets/go-fixtures%2F%2B/ingest" {
		t.Fatal("central ingest URL did not encode the full dataset path segment")
	}
	requests := make(chan map[string]any, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if r.URL.EscapedPath() != "/v1/ingest/go-fixtures%2F%2B" || r.Header.Get("Authorization") != "Bearer go-fixture-axiom-token" ||
			r.Header.Get("X-Axiom-Org-Id") != "go-fixture-org" || json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("Axiom direct ingest lost the configured scope, route or payload")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		requests <- body
		_, _ = io.WriteString(w, `{"failed":"0"}`)
	}))
	defer server.Close()
	t.Setenv("AXIOM_TOKEN", "go-fixture-axiom-token")
	t.Setenv("AXIOM_ORG_ID", "go-fixture-org")
	t.Setenv("AXIOM_DATASET", dataset)
	t.Setenv("AXIOM_EDGE_URL", " "+server.URL+"/// ")
	t.Setenv("NODE_ENV", "go-fixture-env")
	var warnings, transforms atomic.Int32
	client, err := axiom.NewIngesterFromEnv(axiom.Config{
		Service: "go-stamp", FlushInterval: time.Hour, MaxBatchBytes: 4_096,
		BeforeSend: func(event analytics.Properties) analytics.Properties {
			transforms.Add(1)
			switch event["event"] {
			case "go-filter":
				return nil
			case "go-panic":
				panic("go-private-transform-failure")
			}
			delete(event, "go-private-field")
			return event
		},
		Warn: func(message string, detail map[string]any) {
			if message != "Axiom dropped an event" || len(detail) != 1 {
				t.Error("Axiom warning included raw data or unexpected details")
			}
			warnings.Add(1)
		},
	})
	if err != nil || !client.Enabled() || client.Dataset() != dataset {
		t.Fatal("Axiom direct client did not inherit configured deployment details")
	}
	defer client.Shutdown(t.Context())
	cycle := map[string]any{}
	cycle["self"] = cycle
	bigValue := new(big.Int).Lsh(big.NewInt(1), 70)
	wrapped := fmt.Errorf("go-outer: %w", errors.New("go-inner"))
	encoded, err := axiom.SafeStringify(wrapped)
	if err != nil || !bytes.Contains(encoded, []byte(`"cause":{"message":"go-inner","name":"Error"}`)) {
		t.Fatal("Axiom safe serialization dropped the nested diagnostic cause")
	}
	client.Ingest(analytics.Properties{"event": "go-filter"})
	client.Ingest(analytics.Properties{"event": "go-panic"})
	client.Ingest(analytics.Properties{"event": "go-invalid", "bad": make(chan int)})
	client.Ingest(analytics.Properties{"event": "go-oversized", "blob": strings.Repeat("a", 4_096)})
	client.Ingest(analytics.Properties{"event": "go-valid", "go-private-field": "go-private-value", "cycle": cycle, "count": bigValue, "service": "go-event-service"})
	if err := client.Flush(t.Context()); err != nil {
		t.Fatal("Axiom did not flush the normalized direct event")
	}
	select {
	case body := <-requests:
		loop, _ := body["cycle"].(map[string]any)
		if body["event"] != "go-valid" || body["env"] != "go-fixture-env" || body["service"] != "go-event-service" ||
			body["count"] != bigValue.String() || loop["self"] != "[Circular]" || body["go-private-field"] != nil {
			t.Fatal("Axiom lost transformed, cyclic, large integer or stamped fields")
		}
	default:
		t.Fatal("Axiom did not deliver the accepted direct event")
	}
	if stats := client.Stats(); stats.Queued != 1 || stats.Sent != 1 || stats.Dropped != 4 || stats.Pending != 0 || warnings.Load() != 2 {
		t.Fatal("Axiom dropped-event accounting or warning throttling diverged")
	}
	if err := client.Shutdown(t.Context()); err != nil {
		t.Fatal("could not finish the direct ingester")
	}
	before := transforms.Load()
	client.Ingest(analytics.Properties{"event": "go-panic"})
	if stats := client.Stats(); stats.Dropped != 5 || warnings.Load() != 2 || transforms.Load() != before {
		t.Fatal("closed ingester did not count and discard a new event without transforming it")
	}
}

func TestAxiomShutdownDrainBudget(t *testing.T) {
	for _, takeDeadline := range []bool{false, true} {
		name := "in-flight completes"
		if takeDeadline {
			name = "deadline cancels"
		}
		t.Run(name, func(t *testing.T) {
			arrived, release, canceled := make(chan struct{}), make(chan struct{}), make(chan struct{})
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.Copy(io.Discard, r.Body)
				close(arrived)
				select {
				case <-release:
					_, _ = io.WriteString(w, `{"failed":0}`)
				case <-r.Context().Done():
					close(canceled)
				}
			}))
			defer server.Close()
			warnings := make(chan map[string]any, 1)
			client, err := axiom.NewIngester(axiom.Config{Endpoint: server.URL, Token: "go-budget-token", Dataset: "go-budget",
				MaxBatchEvents: 1, FlushInterval: time.Hour,
				Warn: func(_ string, detail map[string]any) { warnings <- detail }})
			if err != nil {
				t.Fatal(err)
			}
			client.Ingest(analytics.Properties{"event": "go-budget-event"})
			select {
			case <-arrived:
			case <-time.After(time.Second):
				t.Fatal("Axiom never started the queued delivery")
			}
			budget := time.Second
			if takeDeadline {
				budget = 40 * time.Millisecond
			}
			ctx, cancel := context.WithTimeout(t.Context(), budget)
			defer cancel()
			finished := make(chan error, 1)
			go func() { finished <- client.Shutdown(ctx) }()
			if !takeDeadline {
				select {
				case <-finished:
					t.Fatal("shutdown interrupted a send before its budget expired")
				case <-time.After(15 * time.Millisecond):
				}
				close(release)
			}
			select {
			case err = <-finished:
			case <-time.After(2 * time.Second):
				t.Fatal("shutdown did not return when its budget expired")
			}
			stats := client.Stats()
			if !takeDeadline {
				if err != nil || stats.Sent != 1 || stats.Pending != 0 || stats.Dropped != 0 || len(warnings) != 0 {
					t.Fatal("shutdown discarded a batch that completed within its budget")
				}
				return
			}
			if !errors.Is(err, context.DeadlineExceeded) || stats.Sent != 0 || stats.Pending != 0 || stats.Dropped != 1 || len(warnings) != 1 {
				t.Fatal("shutdown did not count and report the canceled batch once")
			}
			if detail := <-warnings; detail["lost"] != uint64(1) || detail["pending"] != uint64(1) {
				t.Fatal("shutdown warning did not preserve the pending and lost counts")
			}
			select {
			case <-canceled:
			case <-time.After(time.Second):
				t.Fatal("the in-flight request outlived the shutdown deadline")
			}
		})
	}
}

func TestAxiomByteBackpressureAndPermanentRejection(t *testing.T) {
	requests := make(chan map[string]any, 2)
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		var event map[string]any
		if err != nil || len(body) > 200 || json.Unmarshal(body, &event) != nil {
			t.Error("Axiom did not retain a byte-bounded single event")
		}
		requests <- event
		if attempts.Add(1) == 1 {
			http.Error(w, "go-private-upstream-message", http.StatusBadRequest)
			return
		}
		_, _ = io.WriteString(w, `{"failed":0}`)
	}))
	defer server.Close()
	client, err := axiom.NewIngester(axiom.Config{Endpoint: server.URL, Token: "go-backpressure-token", Dataset: "go-backpressure",
		FlushInterval: time.Hour, MaxBatchBytes: 200, MaxQueueBytes: 200, Warn: func(string, map[string]any) {}})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Shutdown(t.Context())
	track := func(name string) {
		client.Ingest(analytics.Properties{"event": name, "blob": strings.Repeat("x", 100)})
	}
	track("go-oldest")
	track("go-newest")
	if stats := client.Stats(); stats.Pending != 1 || stats.Queued != 1 || stats.Dropped != 1 {
		t.Fatal("byte backpressure did not preserve the oldest queued event")
	}
	if err := client.Flush(t.Context()); err == nil || strings.Contains(err.Error(), "go-private") || attempts.Load() != 1 {
		t.Fatal("Axiom did not sanitize the permanent rejection or tried the same request again")
	}
	track("go-after-drain")
	if err := client.Flush(t.Context()); err != nil {
		t.Fatal("Axiom did not release queue bytes when it removed the rejected event")
	}
	first, last := <-requests, <-requests
	if first["event"] != "go-oldest" || last["event"] != "go-after-drain" {
		t.Fatal("Axiom sent a discarded event or changed delivery order")
	}
	if stats := client.Stats(); stats.Queued != 2 || stats.Sent != 1 || stats.Dropped != 2 || stats.Pending != 0 {
		t.Fatal("Axiom counters diverged after a rejected and an accepted batch")
	}
}

func sendAll(t *testing.T, provider analytics.Provider) {
	t.Helper()
	ctx := t.Context()
	results := errors.Join(
		provider.Identify(ctx, analytics.User{UserID: "go-person", Traits: analytics.Properties{"kind": "go-fixture"}}),
		provider.Track(ctx, analytics.Event{Name: "go-fixture", AnonymousID: "go-anonymous", Properties: analytics.Properties{"tag": "go-marker"},
			Timestamp: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)}),
		provider.Page(ctx, analytics.PageView{UserID: "go-person", Path: "/go-test"}),
		analytics.Group(ctx, provider, "go-team", analytics.Properties{"kind": "go-fixture"}),
	)
	if results != nil {
		t.Fatal(results)
	}
}

func TestAnalyticsVendorsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_ANALYTICS_VENDOR") != "1" {
		t.Skip("live sandbox analytics fixtures are opt-in")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	event := analytics.Event{Name: "go-backend.analytics_contract", AnonymousID: fmt.Sprintf("go-analytics-%d", time.Now().UnixNano()),
		Properties: analytics.Properties{"fixture": "go-backend-contract", "$process_person_profile": false},
	}
	t.Run("posthog", func(t *testing.T) {
		token := os.Getenv("POSTHOG_API_KEY")
		if token == "" {
			t.Skip("credential is unset")
		}
		provider, err := posthog.NewClient("", "")
		if err != nil {
			t.Fatal(err)
		}
		defer provider.Shutdown(ctx)
		if err := provider.Track(ctx, event); err != nil {
			t.Fatal(err)
		}
		if err := provider.Flush(ctx); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("mixpanel", func(t *testing.T) {
		token := os.Getenv("MIXPANEL_TOKEN")
		if token == "" {
			t.Skip("credential is unset")
		}
		provider, err := mixpanel.NewFromEnv(mixpanel.Config{})
		if err != nil {
			t.Fatal(err)
		}
		if err := provider.Track(ctx, event); err != nil {
			t.Fatal(err)
		}
		if err := provider.Page(ctx, analytics.PageView{AnonymousID: event.AnonymousID, Name: "go-contract-page",
			Path: "/go-analytics-contract", Properties: analytics.Properties{"fixture": "go-backend-contract", "$process_person_profile": false}}); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("axiom", func(t *testing.T) {
		token, dataset := os.Getenv("AXIOM_TOKEN"), os.Getenv("AXIOM_DATASET")
		if token == "" || dataset == "" {
			t.Skip("credential or dataset is unset")
		}
		provider, err := axiom.NewFromEnv(axiom.Config{FlushInterval: time.Hour})
		if err != nil {
			t.Fatal(err)
		}
		defer provider.Shutdown(ctx)
		if err := provider.Track(ctx, event); err != nil {
			t.Fatal(err)
		}
		if err := provider.Flush(ctx); err != nil || provider.Stats().Sent != 1 {
			t.Fatalf("Axiom did not acknowledge the isolated test event: %v", err)
		}
	})
}
