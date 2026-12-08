package molecule

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/uptime"
)

func TestHostedUptimeServiceProtocol(t *testing.T) {
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer go-fixture-uptime" {
			t.Error("hosted probe used incorrect authentication or method")
		}
		w.Header().Set("Content-Type", "application/json")
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error("hosted uptime received an invalid request shape")
		}
		switch r.URL.Path {
		case "/api/v1/services/uptime/probe":
			if body["url"] != "https://example.com/go-uptime" || body["method"] != "GET" || body["timeoutMs"] != float64(10000) {
				t.Error("hosted probe did not send the normalized spec")
			}
			_, _ = io.WriteString(w, `{"status":"down","checkedAt":"2026-12-07T10:00:00.000Z","url":"https://example.com/go-uptime","httpStatus":503}`)
		case "/api/v1/services/uptime/schedule":
			if _, found := body["alertPush"]; !found || body["alertPush"] != nil || body["intervalSeconds"] != float64(60) || body["paused"] != false {
				t.Error("monitor lifecycle did not preserve explicit alert disable and pause flag")
			}
			_, _ = io.WriteString(w, `{"monitor":{"id":"go-monitor","intervalSeconds":60,"spec":{}}}`)
		case "/api/v1/services/uptime/monitors":
			_, _ = io.WriteString(w, `{}`)
		case "/api/v1/services/uptime/history":
			if body["monitorId"] != "go-monitor" || body["limit"] != float64(100) {
				t.Error("monitor history filters did not match the hosted contract")
			}
			_, _ = io.WriteString(w, `{"monitor":{"id":"go-monitor"},"checks":[],"summary":{"total":0,"uptimePercent":null}}`)
		case "/api/v1/services/uptime/remove":
			if body["id"] != "go-monitor" {
				t.Error("monitor removal did not use the correct ID")
			}
			w.WriteHeader(404)
			_, _ = io.WriteString(w, `{"errorKey":"hostedServices.error.notFound","error":"go-fixture-internal-details"}`)
		default:
			t.Error("request reached an unexpected hosted uptime path")
			w.WriteHeader(500)
		}
	}))
	defer server.Close()
	client, err := New(Config{APIKey: "go-fixture-uptime", ServicesURL: server.URL + "/api/v1/services"})
	if err != nil {
		t.Fatal(err)
	}
	spec := uptime.Spec{URL: "https://example.com/go-uptime"}
	if result, err := client.Probe(t.Context(), spec); err != nil || result.Status != uptime.Down || result.HTTPStatus == nil || *result.HTTPStatus != 503 {
		t.Fatal("a completed hosted probe with a down verdict was treated as a failed service request")
	}
	paused := false
	if monitor, err := client.ScheduleMonitor(t.Context(), ScheduleInput{Spec: spec, IntervalSeconds: 60, ClearAlert: true, Paused: &paused}); err != nil || monitor.ID != "go-monitor" {
		t.Fatal("monitor scheduling did not return its persisted identity")
	}
	if monitors, err := client.ListMonitors(t.Context()); err != nil || monitors == nil || len(monitors) != 0 {
		t.Fatal("empty hosted monitor list did not normalize to an array")
	}
	if history, err := client.MonitorHistory(t.Context(), "go-monitor", 0); err != nil || history.Monitor.ID != "go-monitor" || history.Checks == nil {
		t.Fatal("monitor history did not return the expected view")
	}
	var rejected *Error
	if _, err := client.RemoveMonitor(t.Context(), "go-monitor"); !errors.As(err, &rejected) || rejected.Status != 404 ||
		rejected.ErrorKey != "hostedServices.error.notFound" || strings.Contains(err.Error(), "go-fixture-internal-details") {
		t.Fatal("hosted refusal did not preserve its typed safe error")
	}
	if _, err := client.ScheduleMonitor(t.Context(), ScheduleInput{Spec: spec, IntervalSeconds: 59}); !errors.As(err, &rejected) ||
		rejected.Status != 400 || hits.Load() != 5 {
		t.Fatal("invalid schedule went to the hosted service")
	}
	if _, err := New(Config{ServicesURL: "http://example.com/"}); err == nil {
		t.Fatal("public HTTP services endpoint was accepted")
	}
}

func TestHostedUptimeCredentialsStayScoped(t *testing.T) {
	const key = "go-fixture-hosted-token"
	t.Setenv("MOLECULE_API_KEY", key)
	t.Setenv("MOLECULE_SERVICES_URL", "")
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+key {
			t.Error("configured hosted endpoint did not receive the synthetic token")
		}
		_, _ = io.WriteString(w, `{"removed":true,"id":"go-monitor"}`)
	}))
	defer server.Close()
	client, err := New(Config{ServicesURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	var rejected *Error
	if _, err := client.RemoveMonitor(t.Context(), "go-monitor"); !errors.As(err, &rejected) ||
		rejected.Status != http.StatusUnauthorized || calls.Load() != 0 {
		t.Fatal("an explicitly selected endpoint used the environment token")
	}
	t.Setenv("MOLECULE_SERVICES_URL", server.URL)
	client, err = New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	if result, err := client.RemoveMonitor(t.Context(), "go-monitor"); err != nil || !result.Removed ||
		result.ID != "go-monitor" || calls.Load() != 1 {
		t.Fatal("the environment-selected endpoint did not use its token")
	}
	subscription := PushSubscription{Endpoint: "https://go-fixture.example.com/" + key}
	if strings.Contains(fmt.Sprintf("%+v %#v %#v", Config{APIKey: key}, client, subscription), key) {
		t.Fatal("hosted provider diagnostics exposed credentials")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 1 || definitions[0].Key != "MOLECULE_API_KEY" || definitions[0].Required == nil || !*definitions[0].Required {
		t.Fatal("hosted provider did not describe its required configuration")
	}
}

func TestHostedMonitorScheduleAndRemove(t *testing.T) {
	const monitorID = "go-monitor-lifecycle"
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		switch r.URL.Path {
		case "/uptime/schedule":
			var body struct {
				ID        string            `json:"id"`
				URL       string            `json:"url"`
				Method    string            `json:"method"`
				Interval  int               `json:"intervalSeconds"`
				AlertPush *PushSubscription `json:"alertPush"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.ID != monitorID ||
				body.URL != "https://example.com/go-monitor" || body.Method != http.MethodHead ||
				body.Interval != MaxIntervalSeconds || body.AlertPush == nil ||
				body.AlertPush.Endpoint != "https://go-push.example.com/go-uptime" ||
				body.AlertPush.Keys.P256DH != "go-fixture-public-key" || body.AlertPush.Keys.Auth != "go-fixture-auth" {
				t.Error("monitor update did not deliver the complete push subscription and probe")
			}
			_, _ = io.WriteString(w, `{"monitor":{"id":"go-monitor-lifecycle","alerting":true,"intervalSeconds":86400}}`)
		case "/uptime/remove":
			_, _ = io.WriteString(w, `{"removed":true,"id":"go-monitor-lifecycle"}`)
		default:
			t.Error("unexpected monitor lifecycle operation")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	client, err := New(Config{ServicesURL: server.URL, APIKey: "go-fixture-lifecycle"})
	if err != nil {
		t.Fatal(err)
	}
	subscription := &PushSubscription{Endpoint: "https://go-push.example.com/go-uptime"}
	subscription.Keys.P256DH, subscription.Keys.Auth = "go-fixture-public-key", "go-fixture-auth"
	input := ScheduleInput{Spec: uptime.Spec{URL: "https://example.com/go-monitor", Method: http.MethodHead},
		ID: monitorID, IntervalSeconds: MaxIntervalSeconds, AlertPush: subscription}
	if monitor, err := client.ScheduleMonitor(t.Context(), input); err != nil || monitor.ID != monitorID || !monitor.Alerting {
		t.Fatal("monitor update did not return its configured alert status")
	}
	if removal, err := client.RemoveMonitor(t.Context(), monitorID); err != nil || !removal.Removed || removal.ID != monitorID {
		t.Fatal("monitor removal did not return the isolated identity")
	}
	var rejected *Error
	if _, err := client.MonitorHistory(t.Context(), monitorID, MaxHistoryLimit+1); !errors.As(err, &rejected) ||
		rejected.Status != http.StatusBadRequest || requests.Load() != 2 {
		t.Fatal("out-of-range history requests reached the hosted endpoint")
	}
}
