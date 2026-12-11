package console

import (
	"context"
	"reflect"
	"testing"

	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/logger"
)

type loggerFunc func(logger.Level, string, ...logger.Field)

func (f loggerFunc) Log(_ context.Context, level logger.Level, text string, fields ...logger.Field) {
	f(level, text, fields...)
}

func TestConsoleActivityMessageAndPayload(t *testing.T) {
	item := activity.Event{ID: "go-console", Type: activity.SMS, Status: activity.Captured,
		Recipient: "go-synthetic-recipient", Summary: "go-summary", Payload: map[string]string{"body": "go-fixture"}}
	calls := 0
	sink := New(loggerFunc(func(level logger.Level, message string, fields ...logger.Field) {
		if level != logger.Info || message != "[activity] sms captured → go-synthetic-recipient: go-summary" ||
			len(fields) != 1 || fields[0].Key != "event" || !reflect.DeepEqual(fields[0].Value, item) {
			t.Fatal("console activity lost its message or event metadata")
		}
		calls++
	}))
	if err := sink.Record(t.Context(), item); err != nil || calls != 1 {
		t.Fatal("console sink did not emit the capture")
	}
	panicking := New(loggerFunc(func(logger.Level, string, ...logger.Field) { panic("go logger failure") }))
	if err := panicking.Record(t.Context(), item); err != nil {
		t.Fatal("console logging failure escaped the capture")
	}
}
