// Package console logs captured activity through a Molecule logger.
package console

import (
	"context"

	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/logger"
)

type Sink struct{ log logger.Logger }

var _ activity.Sink = (*Sink)(nil)

func New(log logger.Logger) *Sink {
	if log == nil {
		log = logger.NewProxy(nil, nil)
	}
	return &Sink{log: log}
}

func (s *Sink) Record(ctx context.Context, event activity.Event) error {
	message := "[activity] " + string(event.Type) + " " + string(event.Status)
	if event.Recipient != "" {
		message += " → " + event.Recipient
	}
	if event.Summary != "" {
		message += ": " + event.Summary
	}
	defer func() { _ = recover() }()
	s.log.Log(ctx, logger.Info, message, logger.Field{Key: "event", Value: event})
	return nil
}
