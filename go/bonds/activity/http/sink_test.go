package http

import (
	"context"
	"encoding/json"
	nethttp "net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/logger"
)

type loggerFunc func(logger.Level, string, ...logger.Field)

func (f loggerFunc) Log(_ context.Context, level logger.Level, text string, fields ...logger.Field) {
	f(level, text, fields...)
}

func TestActivityHTTPProtocolAndOptionalConfiguration(t *testing.T) {
	const token = "go-placeholder-bearer"
	const app = "go-fixture-app"
	event := activity.Event{
		ID: "go-activity-http", Type: activity.Channel, Status: activity.Captured, Recipient: "go-test-channel", Timestamp: "2026-12-07T22:30:00.000Z",
	}
	var calls atomic.Int64
	var unauthorized atomic.Int64
	target := httptest.NewServer(nethttp.HandlerFunc(func(w nethttp.ResponseWriter, r *nethttp.Request) {
		unauthorized.Add(1)
		w.WriteHeader(nethttp.StatusNoContent)
	}))
	defer target.Close()
	ingest := httptest.NewServer(nethttp.HandlerFunc(func(w nethttp.ResponseWriter, r *nethttp.Request) {
		calls.Add(1)
		var decoded activity.Event
		if r.Method != nethttp.MethodPost || r.Header.Get("Content-Type") != "application/json" ||
			r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("X-Molecule-App-Id") != app ||
			json.NewDecoder(r.Body).Decode(&decoded) != nil || decoded.ID != event.ID || decoded.Recipient != event.Recipient {
			t.Error("activity POST did not match the outgoing contract")
		}
		w.Header().Set("Location", target.URL)
		w.WriteHeader(nethttp.StatusTemporaryRedirect)
	}))
	defer ingest.Close()
	t.Setenv(URLKey, "")
	t.Setenv(TokenKey, "")
	t.Setenv(AppIDKey, "")
	var records []string
	sink := New(Config{Logger: loggerFunc(func(_ logger.Level, message string, _ ...logger.Field) {
		records = append(records, message)
	})})
	if err := sink.Record(t.Context(), event); err != nil || calls.Load() != 0 || len(records) != 1 {
		t.Fatal("unconfigured HTTP capture tried to contact a service")
	}
	t.Setenv(URLKey, ingest.URL)
	t.Setenv(TokenKey, token)
	t.Setenv(AppIDKey, app)
	if err := sink.Record(t.Context(), event); err != nil || calls.Load() != 1 || unauthorized.Load() != 0 || len(records) != 2 {
		t.Fatal("redirect response was not contained by the HTTP sink")
	}
	if strings.Contains(strings.Join(records, "\n"), token) {
		t.Fatal("the HTTP sink logged authorization credentials")
	}
	blank := ""
	silenced := New(Config{URL: &blank, Logger: loggerFunc(func(logger.Level, string, ...logger.Field) {})})
	if err := silenced.Record(t.Context(), event); err != nil || calls.Load() != 1 {
		t.Fatal("explicitly empty URL did not override environment configuration")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 1 || definitions[0].Key != URLKey || definitions[0].Required == nil || *definitions[0].Required {
		t.Fatal("optional endpoint metadata drifted")
	}
}
