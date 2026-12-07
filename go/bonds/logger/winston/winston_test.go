package winston

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/logger"
)

func TestWinstonLiveTransportsAndErrorShape(t *testing.T) {
	requests := make(chan map[string]json.RawMessage, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var data map[string]json.RawMessage
		if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" ||
			json.NewDecoder(r.Body).Decode(&data) != nil {
			http.Error(w, "invalid fixture request", http.StatusBadRequest)
			return
		}
		requests <- data
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	var output bytes.Buffer
	filename := filepath.Join(t.TempDir(), "go-winston.jsonl")
	info, debug, errorLevel := logger.Info, logger.Debug, logger.Error
	now := time.Date(2026, time.December, 7, 22, 30, 0, 0, time.UTC)
	provider, err := New(Options{
		Minimum: &info, Clock: func() time.Time { return now },
		Transports: []Transport{
			{Type: "http", Endpoint: server.URL, Minimum: &errorLevel},
			{Type: "stream", Writer: &output, Minimum: &debug},
			{Type: "file", Filename: filename},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	ctx := t.Context()
	provider.Log(ctx, logger.Debug, "go-stream-only")
	provider.Log(ctx, logger.Error, "go-request-failed",
		logger.Field{Key: "requestId", Value: "go-request"},
		logger.Field{Key: "error", Value: errors.New("go-fixture-error")},
	)
	select {
	case request := <-requests:
		var failure struct{ Type, Message, Stack string }
		if string(request["timestamp"]) != `"2026-12-07T22:30:00.000Z"` ||
			string(request["level"]) != `"error"` || string(request["message"]) != `"go-request-failed"` ||
			string(request["requestId"]) != `"go-request"` || json.Unmarshal(request["error"], &failure) != nil ||
			failure.Type == "" || failure.Message != "go-fixture-error" ||
			!strings.Contains(failure.Stack, "TestWinstonLiveTransportsAndErrorShape") {
			t.Fatal("Winston HTTP record lost its public field or structured error metadata")
		}
	default:
		t.Fatal("Winston HTTP transport did not reach the loopback server")
	}
	select {
	case <-requests:
		t.Fatal("an HTTP transport received a record below its explicit minimum")
	default:
	}
	if err := provider.Close(); err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(filename)
	if err != nil || strings.Contains(string(body), "go-stream-only") ||
		!strings.Contains(string(body), "go-request-failed") || strings.Count(string(body), "\n") != 1 {
		t.Fatal("file transport failed level inheritance or did not persist the log")
	}
	if !strings.Contains(output.String(), "go-stream-only") || strings.Count(output.String(), "\n") != 2 {
		t.Fatal("stream transport did not apply its independent minimum")
	}
	provider.Log(ctx, logger.Error, "go-after-close")
	if strings.Contains(output.String(), "go-after-close") {
		t.Fatal("closed logger wrote to a retired transport")
	}
}

func TestWinstonConsoleAndSilentContract(t *testing.T) {
	var sink bytes.Buffer
	provider, err := New(Options{Format: "console", Color: true, Transports: []Transport{{Type: "console", Writer: &sink}}})
	if err != nil {
		t.Fatal(err)
	}
	provider.Log(t.Context(), logger.Trace, "go-trace", logger.Field{Key: "scope", Value: "go-scope"})
	if text := sink.String(); !strings.Contains(text, "\x1b[35msilly\x1b[0m: go-trace") || !strings.Contains(text, `"scope":"go-scope"`) {
		t.Fatal("Winston console output did not preserve its trace label and metadata")
	}
	sink.Reset()
	silent := logger.Silent
	alternate, err := New(Options{Minimum: &silent, Transports: []Transport{{Type: "stream", Writer: &sink}}})
	if err != nil {
		t.Fatal(err)
	}
	alternate.Log(t.Context(), logger.Error, "go-suppressed")
	if sink.Len() != 0 {
		t.Fatal("global silent filtered incorrectly")
	}
	if _, err := New(Options{Transports: []Transport{{Type: "stream"}}}); err == nil {
		t.Fatal("invalid writable stream was accepted")
	}
}
