// Package queue defines the Molecule queue provider contract.
package queue

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

// Category is the queue provider bond category.
const Category = "queue"

// Message is a JSON payload, its optional identification, and delivery attributes.
type Message struct {
	Body            json.RawMessage
	ID              string
	Delay           time.Duration
	Attributes      map[string]any
	GroupID         string
	DeduplicationID string
}

// Delivery conveys a leased message. Ack removes it and Nack releases it.
// The lease is scoped to one delivery attempt.
type Delivery interface {
	Message() Message
	Receipt() string
	ReceiveCount() int
	SentAt() time.Time
	Ack(context.Context) error
	Nack(context.Context) error
}

// ReceiveOptions configures a bounded poll and delivery lease.
type ReceiveOptions struct {
	Limit      int
	Visibility time.Duration
	Wait       time.Duration
}

// Options configures queue-level defaults.
type Options struct {
	FIFO          bool
	Visibility    time.Duration
	Retention     time.Duration
	MaxBytes      int
	DeadLetter    string
	MaxDeliveries int
}

// Queue is a handle for a named queue.
type Queue interface {
	Name() string
	Send(context.Context, Message) (string, error)
	SendBatch(context.Context, []Message) ([]string, error)
	Receive(context.Context, ReceiveOptions) ([]Delivery, error)
	Size(context.Context) (int64, error)
	Purge(context.Context) error
}

// Provider owns queues and manages their lifecycle.
type Provider interface {
	Queue(context.Context, string) (Queue, error)
	Create(context.Context, string, Options) (Queue, error)
	Delete(context.Context, string) error
	List(context.Context) ([]string, error)
	Ping(context.Context) error
	Close() error
}

// BatchError records how many messages were confirmed before an operation failed.
// Retrying callers should reconcile acknowledged IDs before resending.
type BatchError struct {
	Confirmed int
	Cause     error
}

func (e *BatchError) Error() string { return "queue: batch delivery was incomplete" }
func (e *BatchError) Unwrap() error { return e.Cause }

// Handler processes one delivery. Returning an error leaves it eligible for retry.
type Handler func(context.Context, Delivery) error

// Consume polls a queue until cancellation or a broker failure. The handler
// owns application work, and Consume acknowledges only successful handler calls.
func Consume(ctx context.Context, source Queue, options ReceiveOptions, handler Handler) error {
	if options.Limit == 0 {
		options.Limit = 1
	}
	if options.Wait == 0 {
		options.Wait = time.Second
	}
	for ctx.Err() == nil {
		messages, err := source.Receive(ctx, options)
		if err != nil {
			return err
		}
		for _, message := range messages {
			if err = handler(ctx, message); err != nil {
				nackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
				nackErr := message.Nack(nackCtx)
				cancel()
				return errors.Join(err, nackErr)
			}
			if err = message.Ack(ctx); err != nil {
				return err
			}
		}
	}
	return ctx.Err()
}
