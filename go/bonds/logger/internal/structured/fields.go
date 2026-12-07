// Package structured holds the common JSON field encoding for structured loggers.
package structured

import (
	"encoding/json"
	"reflect"
	"runtime"
	"strings"

	"github.com/molecule-dev/molecule/go/core/logger"
)

type Error struct {
	Type    string `json:"type"`
	Message string `json:"message"`
	Stack   string `json:"stack,omitempty"`
}

func stackOf(err error) string {
	if source, ok := err.(interface{ StackTrace() string }); ok && source.StackTrace() != "" {
		return source.StackTrace()
	}
	counters := make([]uintptr, 24)
	n := runtime.Callers(4, counters)
	frames := runtime.CallersFrames(counters[:n])
	var stack strings.Builder
	for {
		frame, more := frames.Next()
		if frame.Function != "" {
			if stack.Len() > 0 {
				stack.WriteByte('\n')
			}
			stack.WriteString(frame.Function)
			stack.WriteString(" at ")
			stack.WriteString(frame.File)
		}
		if !more {
			break
		}
	}
	return stack.String()
}

// Fields merges caller fields and verifies each JSON value independently.
// Invalid values get a stable marker so one unsupported value cannot drop a line.
func Fields(bindings, values []logger.Field) map[string]json.RawMessage {
	out := make(map[string]json.RawMessage, len(bindings)+len(values))
	add := func(fields []logger.Field) {
		for _, f := range fields {
			if f.Key == "" {
				continue
			}
			value := f.Value
			if err, ok := value.(error); ok {
				ref := reflect.ValueOf(err)
				if ref.Kind() == reflect.Pointer && ref.IsNil() {
					value = nil
				} else {
					value = Error{Type: reflect.TypeOf(err).String(), Message: err.Error(), Stack: stackOf(err)}
				}
			}
			out[f.Key] = Encode(value)
		}
	}
	add(bindings)
	add(values)
	return out
}

func Encode(value any) json.RawMessage {
	raw, err := json.Marshal(value)
	if err != nil {
		return json.RawMessage(`"[unserializable]"`)
	}
	return raw
}
