package molecule

import (
	"encoding/json"
	"errors"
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
