package logger

import (
	"bytes"
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type sink struct {
	mu       sync.Mutex
	messages []string
}

func (s *sink) Log(_ context.Context, _ Level, message string, _ ...Field) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.messages = append(s.messages, message)
}

func TestProxyLoggingContract(t *testing.T) {
	t.Setenv("LOG_LEVEL", "WARN")
	var console bytes.Buffer
	registry := new(bond.Registry)
	logger := NewProxy(registry, &console)
	t.Setenv("LOG_LEVEL", "DEBUG")
	if logger.Level() != Debug || logger.HasLogger() {
		t.Fatal("logger cached the environment before first use or assumed a custom logger")
	}
	t.Setenv("LOG_LEVEL", "silent")
	if logger.Level() != Debug {
		t.Fatal("the resolved log level changed without a call to SetLevel")
	}
	logger.Log(t.Context(), Trace, "go-trace-suppressed")
	logger.Log(t.Context(), Debug, "go-debug-fallback", Field{Key: "requestId", Value: "go-request"})
	if !strings.Contains(console.String(), "go-debug-fallback") || !strings.Contains(console.String(), "go-request") ||
		strings.Contains(console.String(), "go-trace-suppressed") {
		t.Fatal("fallback level or structured context differed")
	}
	first, second := new(sink), new(sink)
	if err := bond.Register[Logger](registry, Category, first); err != nil || !logger.HasLogger() {
		t.Fatal("proxy did not see a directly bonded logger")
	}
	logger.Log(t.Context(), Debug, "go-first")
	if err := logger.SetLogger(second); err != nil {
		t.Fatal(err)
	}
	logger.Log(t.Context(), Info, "go-second")
	if len(first.messages) != 1 || first.messages[0] != "go-first" || len(second.messages) != 1 || second.messages[0] != "go-second" {
		t.Fatal("a live provider swap dropped or misrouted events")
	}
	if err := logger.SetLevel(Silent); err != nil {
		t.Fatal(err)
	}
	logger.Log(t.Context(), Error, "go-silent")
	if len(second.messages) != 1 || logger.SetLevel(Level(17)) == nil {
		t.Fatal("silent mode emitted or invalid level was accepted")
	}
	if err := logger.ResetLogger(); err != nil || logger.HasLogger() {
		t.Fatal("reset did not restore the application's fallback")
	}
	if err := logger.SetLevel(Info); err != nil {
		t.Fatal(err)
	}
	logger.Log(t.Context(), Info, "go-reset")
	if !strings.Contains(console.String(), "go-reset") {
		t.Fatal("reset left the proxy logging to the custom provider")
	}
	t.Setenv("LOG_LEVEL", "go-invalid")
	if NewProxy(nil, &console).Level() != Info {
		t.Fatal("invalid configuration did not resolve to the info default")
	}
}
