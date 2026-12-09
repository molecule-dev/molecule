// Package queue defines the Molecule queue provider contract.
package queue

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// Category is the queue provider bond category.
const Category = "queue"

var (
	ErrUnbonded = errors.New("queue provider is not configured")
	ErrSource   = errors.New("queue: a queue handle is required")
	ErrHandler  = errors.New("queue: a delivery handler is required")
)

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

// Subscriber is implemented by queue handles with a native delivery loop.
type Subscriber interface {
	Subscribe(context.Context, ReceiveOptions, Handler) (Subscription, error)
}

// Source resolves queue handles before performing delivery operations.
type Source interface {
	Queue(context.Context, string) (Queue, error)
}

// Provider owns queues and manages their lifecycle.
type Provider interface {
	Source
	Create(context.Context, string, Options) (Queue, error)
	Delete(context.Context, string) error
	List(context.Context) ([]string, error)
	Ping(context.Context) error
	Close() error
}

func SetProvider(registry *bond.Registry, provider Source) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Source, error) {
	if registry != nil {
		if provider, ok := bond.Get[Source](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

// OpenQueue resolves a named queue through the bonded provider.
func OpenQueue(ctx context.Context, registry *bond.Registry, name string) (Queue, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Queue(ctx, name)
}

// Send enqueues a message on the selected queue.
func Send(ctx context.Context, registry *bond.Registry, name string, message Message) (string, error) {
	source, err := OpenQueue(ctx, registry, name)
	if err != nil {
		return "", err
	}
	return source.Send(ctx, message)
}

// Receive leases messages for manual acknowledgement.
func Receive(ctx context.Context, registry *bond.Registry, name string, options ReceiveOptions) ([]Delivery, error) {
	source, err := OpenQueue(ctx, registry, name)
	if err != nil {
		return nil, err
	}
	return source.Receive(ctx, options)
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

// Subscription can be stopped independently of other consumers. Done returns
// the terminal delivery error or context cancellation and then closes.
type Subscription struct {
	Stop context.CancelFunc
	Done <-chan error
}

// Subscribe consumes a named queue until stopped or its context ends. It
// retries failed polls with bounded backoff. Failed work returns to the queue.
func Subscribe(ctx context.Context, registry *bond.Registry, name string, options ReceiveOptions, handler Handler) (Subscription, error) {
	if handler == nil {
		return Subscription{}, ErrHandler
	}
	source, err := OpenQueue(ctx, registry, name)
	if err != nil {
		return Subscription{}, err
	}
	if subscriber, ok := source.(Subscriber); ok {
		return subscriber.Subscribe(ctx, options, handler)
	}
	return SubscribePolling(ctx, source, options, handler)
}

// SubscribePolling starts the standard retrying worker for a queue handle.
func SubscribePolling(ctx context.Context, source Queue, options ReceiveOptions, handler Handler) (Subscription, error) {
	if source == nil {
		return Subscription{}, ErrSource
	}
	if handler == nil {
		return Subscription{}, ErrHandler
	}
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() {
		defer close(done)
		defer cancel()
		done <- consume(ctx, source, options, handler, true)
	}()
	return Subscription{Stop: cancel, Done: done}, nil
}

type trackedDelivery struct {
	Delivery
	mu      sync.Mutex
	settled bool
}

func (d *trackedDelivery) finish(ctx context.Context, settle func(context.Context) error) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.settled {
		return nil
	}
	if err := settle(ctx); err != nil {
		return err
	}
	d.settled = true
	return nil
}

func (d *trackedDelivery) Ack(ctx context.Context) error  { return d.finish(ctx, d.Delivery.Ack) }
func (d *trackedDelivery) Nack(ctx context.Context) error { return d.finish(ctx, d.Delivery.Nack) }

// Consume polls a queue until cancellation or a broker failure. The handler
// owns application work, and Consume acknowledges only successful handler calls.
func Consume(ctx context.Context, source Queue, options ReceiveOptions, handler Handler) error {
	return consume(ctx, source, options, handler, false)
}

func consume(ctx context.Context, source Queue, options ReceiveOptions, handler Handler, retry bool) error {
	if source == nil {
		return ErrSource
	}
	if handler == nil {
		return ErrHandler
	}
	if options.Limit == 0 {
		options.Limit = 1
	}
	if options.Wait == 0 {
		options.Wait = time.Second
	}
	failedPolls := 0
	for ctx.Err() == nil {
		messages, err := source.Receive(ctx, options)
		if err != nil {
			if !retry || failedPolls == 5 {
				return err
			}
			waitBeforeRetry(ctx, time.Second<<failedPolls)
			failedPolls++
			continue
		}
		failedPolls = 0
		for _, message := range messages {
			if err := ctx.Err(); err != nil {
				return err
			}
			delivery := &trackedDelivery{Delivery: message}
			workErr := handler(ctx, delivery)
			if workErr != nil && retry {
				delay := time.Second
				if options.Visibility > 0 {
					delay = min(delay, options.Visibility/2)
				}
				waitBeforeRetry(ctx, delay)
			}
			settleCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			if workErr != nil {
				nackErr := delivery.Nack(settleCtx)
				cancel()
				if !retry || nackErr != nil {
					return errors.Join(workErr, nackErr)
				}
				continue
			}
			err := delivery.Ack(settleCtx)
			cancel()
			if err != nil {
				return err
			}
		}
	}
	return ctx.Err()
}

func waitBeforeRetry(ctx context.Context, delay time.Duration) {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-ctx.Done():
	}
}
