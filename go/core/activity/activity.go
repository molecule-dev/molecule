// Package activity records development captures of outbound side effects.
package activity

import (
	"context"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "activity-sink"

const previousCategory = "activity"

type Type string

const (
	Email   Type = "email"
	SMS     Type = "sms"
	Push    Type = "push"
	Webhook Type = "webhook"
	Channel Type = "channel"
)

type Status string

const (
	Captured  Status = "captured"
	Sent      Status = "sent"
	Delivered Status = "delivered"
	Failed    Status = "failed"
)

type Event struct {
	ID        string `json:"id"`
	Type      Type   `json:"type"`
	Status    Status `json:"status"`
	Recipient string `json:"recipient,omitempty"`
	Summary   string `json:"summary,omitempty"`
	Payload   any    `json:"payload,omitempty"`
	Result    any    `json:"result,omitempty"`
	Timestamp string `json:"timestamp"`
}

type Sink interface {
	Record(context.Context, Event) error
}

func SetSink(registry *bond.Registry, sink Sink) error {
	return bond.Replace(registry, Category, sink)
}

func GetSink(registry *bond.Registry) (Sink, bool) {
	if registry == nil {
		return nil, false
	}
	if sink, ok := bond.Get[Sink](registry, Category); ok {
		return sink, true
	}
	return bond.Get[Sink](registry, previousCategory)
}

func HasSink(registry *bond.Registry) bool {
	_, ok := GetSink(registry)
	return ok
}

// RecordIn records through the application's configured sink when present.
func RecordIn(ctx context.Context, registry *bond.Registry, event Event) {
	sink, ok := GetSink(registry)
	if !ok || ctx.Err() != nil || Record(ctx, sink, event) {
		return
	}
	if log, found := bond.Get[logger.Logger](registry, logger.Category); found {
		defer func() { _ = recover() }()
		log.Log(ctx, logger.Warn, "Activity sink failed to record event; continuing (best-effort)",
			logger.Field{Key: "eventId", Value: event.ID}, logger.Field{Key: "eventType", Value: event.Type})
	}
}

// Record contains sink failures so capturing activity cannot turn an already
// executed side effect into a caller-visible failure.
func Record(ctx context.Context, sink Sink, event Event) (ok bool) {
	if sink == nil || ctx.Err() != nil {
		return false
	}
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	return sink.Record(ctx, event) == nil
}
