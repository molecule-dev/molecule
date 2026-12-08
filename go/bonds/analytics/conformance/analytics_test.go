package conformance_test

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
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
			if expect.event == "go-fixture" && item["timestamp"] != "2026-01-02T03:04:05Z" {
				t.Fatal("PostHog timestamp was not retained")
			}
		default:
			t.Fatalf("PostHog request %s did not arrive", expect.event)
		}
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
		if r.Method != "POST" || r.URL.Query().Get("verbose") != "1" || json.NewDecoder(r.Body).Decode(&items) != nil || len(items) != 1 {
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
		provider, err := posthog.New(posthog.Config{Host: os.Getenv("POSTHOG_HOST"), APIKey: token})
		if err != nil {
			t.Fatal(err)
		}
		if err := provider.Track(ctx, event); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("mixpanel", func(t *testing.T) {
		token := os.Getenv("MIXPANEL_TOKEN")
		if token == "" {
			t.Skip("credential is unset")
		}
		endpoint := os.Getenv("MIXPANEL_HOST")
		if endpoint != "" {
			if _, err := url.ParseRequestURI(endpoint); err != nil || !strings.Contains(endpoint, "://") {
				endpoint = "https://" + endpoint
			}
		}
		provider, err := mixpanel.New(mixpanel.Config{Endpoint: endpoint, Token: token})
		if err != nil {
			t.Fatal(err)
		}
		if err := provider.Track(ctx, event); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("axiom", func(t *testing.T) {
		token, dataset := os.Getenv("AXIOM_TOKEN"), os.Getenv("AXIOM_DATASET")
		if token == "" || dataset == "" {
			t.Skip("credential or dataset is unset")
		}
		provider, err := axiom.New(axiom.Config{Token: token, Dataset: dataset, Organization: os.Getenv("AXIOM_ORG_ID"), EdgeURL: os.Getenv("AXIOM_EDGE_URL"),
			FlushInterval: time.Hour})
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
