package loglevel

import (
	"bytes"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/logger"
)

func TestNamedLoggerLevelContract(t *testing.T) {
	var output bytes.Buffer
	factory := NewFactory(&output)
	one, err := factory.New(Options{Name: "go-api"})
	if err != nil || one.Level() != logger.Trace {
		t.Fatal("default named logger did not pass all levels through")
	}
	one.Log(t.Context(), logger.Debug, "go-debug-forwarded")
	minimum := logger.Warn
	same, err := factory.New(Options{Name: "go-api", Level: &minimum})
	if err != nil || same != one || one.Level() != logger.Warn {
		t.Fatal("recreating a named logger did not update the existing instance")
	}
	two, err := factory.New(Options{Name: "go-worker"})
	if err != nil || two == one || two.Level() != logger.Trace {
		t.Fatal("distinct names shared their filtering state")
	}
	one.Log(t.Context(), logger.Debug, "go-debug-suppressed")
	one.Log(t.Context(), logger.Warn, "go-warn-forwarded")
	if err := one.SetLevel(logger.Silent); err != nil {
		t.Fatal(err)
	}
	one.Log(t.Context(), logger.Error, "go-silent-error")
	lines := output.String()
	if !strings.Contains(lines, "go-debug-forwarded") || !strings.Contains(lines, "go-warn-forwarded") ||
		strings.Contains(lines, "go-debug-suppressed") || strings.Contains(lines, "go-silent-error") {
		t.Fatal("named logger did not preserve severity and silence")
	}
}
