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
