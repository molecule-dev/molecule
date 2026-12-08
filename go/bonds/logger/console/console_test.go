package console

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/logger"
)

func TestConsoleLogLevelsAndStructuredOutput(t *testing.T) {
	var stream bytes.Buffer
	provider := New(&stream, logger.Trace, true)
	for _, level := range []logger.Level{logger.Trace, logger.Debug, logger.Info, logger.Warn, logger.Error, logger.Silent} {
		provider.Log(t.Context(), level, "go-message", logger.Field{Key: "scope", Value: "go-fixture"})
	}
	lines := strings.Split(strings.TrimSpace(stream.String()), "\n")
	want := []string{"TRACE", "DEBUG", "INFO", "WARN", "ERROR"}
	if len(lines) != len(want) {
		t.Fatal("logger omitted a severity or emitted a silent record")
	}
	for index, line := range lines {
		var event struct{ Level, Msg, Scope string }
		if err := json.Unmarshal([]byte(line), &event); err != nil || event.Level != want[index] || event.Msg != "go-message" || event.Scope != "go-fixture" {
			t.Fatalf("console severity or fields changed at index %d", index)
		}
	}
	stream.Reset()
	filtered := New(&stream, logger.Warn, false)
	filtered.Log(t.Context(), logger.Info, "go-filtered")
	filtered.Log(t.Context(), logger.Warn, "go-warning")
	if output := stream.String(); !strings.Contains(output, "level=WARN") || !strings.Contains(output, "msg=go-warning") || strings.Contains(output, "go-filtered") {
		t.Fatal("text console did not apply the configured level filter")
	}
}
