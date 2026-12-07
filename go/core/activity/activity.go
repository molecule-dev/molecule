// Package activity records development captures of outbound side effects.
package activity

import "context"

const Category = "activity"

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
