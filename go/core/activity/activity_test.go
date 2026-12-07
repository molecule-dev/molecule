package activity

import (
	"context"
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type recorder func(context.Context, Event) error

func (r recorder) Record(ctx context.Context, event Event) error { return r(ctx, event) }

type loggerFunc func(logger.Level, string, ...logger.Field)

func (f loggerFunc) Log(_ context.Context, level logger.Level, text string, fields ...logger.Field) {
	f(level, text, fields...)
}

func TestActivityBestEffortRegistry(t *testing.T) {
	registry := new(bond.Registry)
	input := Event{ID: "go-activity", Type: Webhook, Status: Captured}
	if _, ok := GetSink(registry); ok || HasSink(registry) || Record(t.Context(), nil, input) {
		t.Fatal("unconfigured activity assumed an output sink")
	}
	RecordIn(t.Context(), nil, input)
	calls := 0
	if err := bond.Register[Sink](registry, previousCategory, recorder(func(_ context.Context, event Event) error {
		calls++
		if event.ID != input.ID {
			t.Fatal("event changed before sink")
		}
		return nil
	})); err != nil {
		t.Fatal(err)
	}
	RecordIn(t.Context(), registry, input)
	if calls != 1 {
		t.Fatal("previous runtime registration could not receive activity")
	}
	warnings := 0
	if err := bond.Register[logger.Logger](registry, logger.Category, loggerFunc(func(level logger.Level, message string, fields ...logger.Field) {
		if level != logger.Warn || len(fields) != 2 || fields[0].Value != input.ID || message == "" {
			t.Fatal("capture warning did not contain safe event metadata")
		}
		warnings++
	})); err != nil {
		t.Fatal(err)
	}
	if err := SetSink(registry, recorder(func(context.Context, Event) error { return errors.New("go-sink failure") })); err != nil {
		t.Fatal(err)
	}
	RecordIn(t.Context(), registry, input)
	if err := SetSink(registry, recorder(func(context.Context, Event) error { panic("go-capture panic") })); err != nil {
		t.Fatal(err)
	}
	RecordIn(t.Context(), registry, input)
	if warnings != 2 || calls != 1 {
		t.Fatal("failed activity leaked to the application or hid its warning")
	}
}
