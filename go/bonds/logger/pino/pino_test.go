package pino

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/logger"
)

type cutoff struct{}

func (cutoff) Write(data []byte) (int, error) { return len(data) - 1, nil }

func TestPinoDefaultWiresProductionAndChildContext(t *testing.T) {
	t.Setenv("NODE_ENV", "production")
	parent := Default()
	if parent == nil || parent.shared.pretty || parent.shared.minimum != logger.Trace {
		t.Fatal("production default did not use the trace-enabled structured transport")
	}
	t.Setenv("NODE_ENV", "development")
	child := Default().Child(logger.Field{Key: "scope", Value: "go-child"})
	if Default() != parent || child.shared != parent.shared || len(child.bindings) != 1 || len(parent.bindings) != 0 {
		t.Fatal("default children did not inherit the shared configuration independently")
	}
}

func TestPinoJSONChildAndDestination(t *testing.T) {
	var target, overridden bytes.Buffer
	now := time.UnixMilli(1796652000000)
	provider, err := New(Options{
		Name: "go-pino", Clock: func() time.Time { return now }, Pretty: true, Destination: &target,
		Transport: []Target{{Writer: &overridden}},
	})
	if err != nil {
		t.Fatal(err)
	}
	child := provider.Child(logger.Field{Key: "requestId", Value: "go-request"})
	child.Log(t.Context(), logger.Debug, "go-debug", logger.Field{Key: "msg", Value: "go-overwrite"})
	child.Log(t.Context(), logger.Error, "go-error",
		logger.Field{Key: "error", Value: errors.New("go-fixture-error")}, logger.Field{Key: "invalid", Value: make(chan int)})
	if overridden.Len() != 0 {
		t.Fatal("configured destination did not take precedence")
	}
	decoder := json.NewDecoder(&target)
	var first, second map[string]json.RawMessage
	if decoder.Decode(&first) != nil || decoder.Decode(&second) != nil {
		t.Fatal("Pino compatible destination did not emit two JSON records")
	}
	if string(first["level"]) != "20" || string(first["time"]) != "1796652000000" ||
		string(first["msg"]) != `"go-debug"` || string(first["name"]) != `"go-pino"` || string(first["requestId"]) != `"go-request"` {
		t.Fatal("Pino wire metadata, level or child bindings changed")
	}
	var failure struct{ Type, Message, Stack string }
	if string(second["level"]) != "50" || json.Unmarshal(second["error"], &failure) != nil ||
		failure.Message != "go-fixture-error" || failure.Type == "" || !strings.Contains(failure.Stack, "TestPinoJSONChildAndDestination") ||
		string(second["invalid"]) != `"[unserializable]"` {
		t.Fatal("structured error or malformed field discarded log context")
	}
}

func TestPinoTransportThresholdAndFailure(t *testing.T) {
	var sink bytes.Buffer
	warn, silent := logger.Warn, logger.Silent
	var failures []error
	provider, err := New(Options{
		Transport: []Target{{Writer: &sink, Minimum: &warn}, {Writer: cutoff{}}},
		OnError:   func(err error) { failures = append(failures, err) },
	})
	if err != nil {
		t.Fatal(err)
	}
	provider.Log(t.Context(), logger.Info, "go-info")
	provider.Log(t.Context(), logger.Warn, "go-warning")
	if strings.Contains(sink.String(), "go-info") || !strings.Contains(sink.String(), "go-warning") ||
		len(failures) != 2 || !errors.Is(failures[0], io.ErrShortWrite) {
		t.Fatal("Pino transports changed filtering or swallowed short writes")
	}
	sink.Reset()
	provider, err = New(Options{Minimum: &silent, Destination: &sink})
	if err != nil {
		t.Fatal(err)
	}
	provider.Log(t.Context(), logger.Error, "go-silent")
	if sink.Len() != 0 {
		t.Fatal("silent Pino logger emitted an error")
	}
}

func TestPinoMixedArgumentsPreserveContextAndError(t *testing.T) {
	var target bytes.Buffer
	provider, err := New(Options{Destination: &target})
	if err != nil {
		t.Fatal(err)
	}
	child := provider.Child(logger.Field{Key: "scope", Value: "go-child"})
	ctx := t.Context()
	child.LogArgs(ctx, logger.Info)
	child.LogArgs(ctx, logger.Info, "go-batch %s %d", "ready", 13, true)
	child.LogArgs(ctx, logger.Info, "go-record", map[string]any{"id": "go-pino"})
	child.LogArgs(ctx, logger.Warn, map[string]any{"severity": 42}, "go-decimal %i %f", "0xA", "4.5ms")
	child.LogArgs(ctx, logger.Error, "go-action", errors.New("go-rejected"))
	child.LogArgs(ctx, logger.Error, errors.New("go-error-only"))
	decoder := json.NewDecoder(&target)
	for i, item := range []struct {
		message, meta, value, failure string
	}{
		{"go-batch ready 13 true", "scope", `"go-child"`, ""},
		{"go-record", "id", `"go-pino"`, ""},
		{"go-decimal 10 4.5", "severity", `42`, ""},
		{"go-action", "scope", `"go-child"`, "go-rejected"},
		{"go-error-only", "scope", `"go-child"`, "go-error-only"},
	} {
		var data map[string]json.RawMessage
		if err := decoder.Decode(&data); err != nil || string(data["msg"]) != `"`+item.message+`"` || string(data[item.meta]) != item.value {
			t.Fatalf("Pino record %d did not preserve the message and context", i)
		}
		if item.failure != "" {
			var failure struct{ Message, Stack string }
			if err := json.Unmarshal(data["err"], &failure); err != nil || failure.Message != item.failure || failure.Stack == "" {
				t.Fatalf("Pino record %d lost its structured error", i)
			}
		}
	}
	var extra json.RawMessage
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		t.Fatal("an empty argument list produced a Pino record")
	}
}

func TestPinoContextOnlyRecordsPreserveOptionalMessage(t *testing.T) {
	var sink bytes.Buffer
	provider, err := New(Options{Destination: &sink})
	if err != nil {
		t.Fatal(err)
	}
	provider.LogArgs(t.Context(), logger.Info, map[string]any{"scope": "go-context"})
	provider.LogArgs(t.Context(), logger.Info, map[string]any{"msg": "go-context-message", "scope": "go-context"})
	provider.Log(t.Context(), logger.Info, "", logger.Field{Key: "msg", Value: "go-overwrite"})
	results := json.NewDecoder(&sink)
	for _, expected := range []string{"", `"go-context-message"`, `""`} {
		var result map[string]json.RawMessage
		if err := results.Decode(&result); err != nil || string(result["msg"]) != expected {
			t.Fatal("context-only logging did not preserve Pino's optional message field")
		}
	}
}
