package posthog

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sync"
	"time"
)

const (
	maxBatchEvents = 1_000
	maxBatchBytes  = 1_000_000
	maxQueueEvents = 10_000
	maxQueueBytes  = 16_000_000
)

var (
	ErrClosed        = errors.New("posthog: event queue is closed")
	ErrQueueFull     = errors.New("posthog: event queue is full")
	ErrEventTooLarge = errors.New("posthog: event is too large")
)

type batchQueue struct {
	mu     sync.Mutex
	events []json.RawMessage
	size   int
	closed bool
	limit  int
	gate   chan struct{}
	wake   chan struct{}
	done   chan struct{}
	cancel context.CancelFunc
	send   func(context.Context, []json.RawMessage) error
}

func newBatchQueue(limit int, interval time.Duration, send func(context.Context, []json.RawMessage) error) *batchQueue {
	ctx, cancel := context.WithCancel(context.Background())
	queue := &batchQueue{limit: limit, gate: make(chan struct{}, 1), wake: make(chan struct{}, 1), done: make(chan struct{}), cancel: cancel, send: send}
	go queue.run(ctx, interval)
	return queue
}

func (q *batchQueue) run(ctx context.Context, interval time.Duration) {
	defer close(q.done)
	timer := time.NewTicker(interval)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		case <-q.wake:
		}
		_ = q.flush(ctx)
	}
}

func (q *batchQueue) enqueue(event json.RawMessage) error {
	size := len(event) + 1
	if size > maxBatchBytes {
		return ErrEventTooLarge
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return ErrClosed
	}
	if len(q.events) >= maxQueueEvents || size > maxQueueBytes-q.size {
		return ErrQueueFull
	}
	q.events = append(q.events, event)
	q.size += size
	if len(q.events) >= q.limit || q.size >= maxBatchBytes {
		select {
		case q.wake <- struct{}{}:
		default:
		}
	}
	return nil
}

func (q *batchQueue) flush(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case q.gate <- struct{}{}:
	}
	defer func() { <-q.gate }()

	q.mu.Lock()
	remaining := len(q.events)
	q.mu.Unlock()
	for remaining > 0 {
		batch, size := q.peek(remaining)
		if err := q.send(ctx, batch); err != nil {
			return err
		}
		q.mu.Lock()
		clear(q.events[:len(batch)])
		q.events = q.events[len(batch):]
		q.size -= size
		if len(q.events) == 0 {
			q.events = nil
		}
		q.mu.Unlock()
		remaining -= len(batch)
	}
	return nil
}

func (q *batchQueue) peek(remaining int) ([]json.RawMessage, int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	var count, size int
	for _, item := range q.events[:min(remaining, q.limit)] {
		next := size + len(item) + 1
		if next > maxBatchBytes {
			break
		}
		count++
		size = next
	}
	return slices.Clone(q.events[:count]), size
}

func (q *batchQueue) shutdown(ctx context.Context) error {
	q.mu.Lock()
	q.closed = true
	q.mu.Unlock()
	q.cancel()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-q.done:
		return q.flush(ctx)
	}
}
