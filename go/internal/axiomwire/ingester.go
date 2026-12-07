package axiomwire

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

var errClosed = errors.New("axiom: ingester is shut down")
var errRejected = errors.New("axiom: some events were rejected")

// Stats reports accepted, delivered, dropped, and waiting event counts.
type Stats struct {
	Queued, Sent, Dropped uint64
	Pending               int
}

type Ingester struct {
	config    Config
	transport vendorwire.Transport
	path      string
	header    http.Header
	stamp     analytics.Properties
	retries   int

	life   context.Context
	cancel context.CancelFunc
	wake   chan struct{}
	gate   chan struct{}
	done   chan struct{}

	mu           sync.Mutex
	events       [][]byte
	bytesQueued  int
	counters     Stats
	closing      bool
	shutdownDone chan struct{}
	shutdownErr  error
}

func newIngester(config Config, transport vendorwire.Transport, path string) (*Ingester, error) {
	if config.FlushInterval < 0 || config.RetryDelay < 0 {
		return nil, errors.New("axiom: invalid flush or retry interval")
	}
	if config.FlushInterval == 0 {
		config.FlushInterval = 2 * time.Second
	}
	if config.RetryDelay == 0 {
		config.RetryDelay = 500 * time.Millisecond
	}
	for _, field := range []struct {
		value    *int
		fallback int
	}{
		{&config.MaxBatchEvents, 500}, {&config.MaxBatchBytes, 1_000_000},
		{&config.MaxQueueEvents, 10_000}, {&config.MaxQueueBytes, 32_000_000},
	} {
		if *field.value < 0 {
			return nil, errors.New("axiom: invalid queue or batch limit")
		}
		if *field.value == 0 {
			*field.value = field.fallback
		}
	}
	config.MaxQueueBytes = max(config.MaxQueueBytes, config.MaxBatchBytes)
	retries := 4
	if config.MaxRetries != nil {
		retries = *config.MaxRetries
		if retries < 0 || retries > 10 {
			return nil, errors.New("axiom: retry limit must be between zero and ten")
		}
	}
	stamp := make(analytics.Properties, len(config.Stamp)+4)
	add(stamp, "service", config.Service)
	add(stamp, "env", config.Environment)
	add(stamp, "region", config.Region)
	add(stamp, "version", config.Version)
	maps.Copy(stamp, config.Stamp)
	header := http.Header{"Authorization": {"Bearer " + config.Token}, "Content-Type": {"application/x-ndjson"}}
	if config.Organization != "" {
		header.Set("X-Axiom-Org-Id", config.Organization)
	}
	life, cancel := context.WithCancel(context.Background())
	queue := &Ingester{
		config: config, transport: transport, path: path, header: header, stamp: stamp, retries: retries,
		life: life, cancel: cancel, wake: make(chan struct{}, 1), gate: make(chan struct{}, 1),
		done: make(chan struct{}), shutdownDone: make(chan struct{}),
	}
	go queue.run()
	return queue, nil
}

func (q *Ingester) run() {
	defer close(q.done)
	ticker := time.NewTicker(q.config.FlushInterval)
	defer ticker.Stop()
	for {
		select {
		case <-q.life.Done():
			return
		case <-ticker.C:
		case <-q.wake:
		}
		_ = q.drain(q.life, q.retries)
	}
}

func (q *Ingester) Enqueue(payload analytics.Properties) {
	stamped := make(analytics.Properties, len(q.stamp)+len(payload))
	maps.Copy(stamped, q.stamp)
	maps.Copy(stamped, payload)
	if q.config.BeforeSend != nil {
		stamped = q.config.BeforeSend(stamped)
	}
	var raw []byte
	if stamped != nil {
		raw, _ = json.Marshal(stamped)
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	size := len(raw) + 1
	if q.closing || raw == nil || size > q.config.MaxBatchBytes ||
		len(q.events) >= q.config.MaxQueueEvents || size > q.config.MaxQueueBytes-q.bytesQueued {
		q.counters.Dropped++
		return
	}
	q.events = append(q.events, raw)
	q.bytesQueued += size
	q.counters.Queued++
	if len(q.events) >= q.config.MaxBatchEvents || q.bytesQueued >= q.config.MaxBatchBytes {
		select {
		case q.wake <- struct{}{}:
		default:
		}
	}
}

func (q *Ingester) Flush(ctx context.Context) error {
	if q.life.Err() != nil {
		return errClosed
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(q.life, cancel)
	defer stop()
	return q.drain(ctx, q.retries)
}

func (q *Ingester) Shutdown(ctx context.Context) error {
	q.mu.Lock()
	if q.closing {
		q.mu.Unlock()
		return q.awaitShutdown(ctx)
	}
	q.closing = true
	q.mu.Unlock()
	q.cancel()
	var err error
	select {
	case <-q.done:
		err = q.drain(ctx, 0)
	case <-ctx.Done():
		err = ctx.Err()
	}
	q.mu.Lock()
	q.counters.Dropped += uint64(len(q.events))
	q.events, q.bytesQueued = nil, 0
	q.shutdownErr = err
	close(q.shutdownDone)
	q.mu.Unlock()
	return err
}

func (q *Ingester) awaitShutdown(ctx context.Context) error {
	select {
	case <-q.shutdownDone:
		return q.shutdownErr
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (q *Ingester) Stats() Stats {
	q.mu.Lock()
	defer q.mu.Unlock()
	stats := q.counters
	stats.Pending = len(q.events)
	return stats
}

func (q *Ingester) drain(ctx context.Context, retries int) error {
	select {
	case q.gate <- struct{}{}:
		defer func() { <-q.gate }()
	case <-ctx.Done():
		return ctx.Err()
	}
	// A snapshot lets this flush finish even if new events keep arriving.
	remaining := q.Stats().Pending
	var firstError error
	for remaining > 0 && ctx.Err() == nil {
		batch := q.take(remaining)
		if len(batch) == 0 {
			break
		}
		sent, err := q.send(ctx, batch, retries)
		q.mu.Lock()
		q.counters.Sent += uint64(sent)
		q.counters.Dropped += uint64(len(batch) - sent)
		q.mu.Unlock()
		if err != nil && firstError == nil {
			firstError = err
		}
		remaining -= len(batch)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return firstError
}

func (q *Ingester) take(remaining int) [][]byte {
	q.mu.Lock()
	defer q.mu.Unlock()
	count, size := 0, 0
	limit := min(remaining, q.config.MaxBatchEvents, len(q.events))
	for count < limit && size+len(q.events[count])+1 <= q.config.MaxBatchBytes {
		size += len(q.events[count]) + 1
		count++
	}
	batch := append([][]byte(nil), q.events[:count]...)
	clear(q.events[:count])
	q.events = q.events[count:]
	if len(q.events) == 0 {
		q.events = nil
	}
	q.bytesQueued -= size
	return batch
}

func (q *Ingester) send(ctx context.Context, batch [][]byte, retries int) (int, error) {
	body := bytes.Join(batch, []byte("\n"))
	delay := min(q.config.RetryDelay, time.Minute)
	for attempt := 0; ; attempt++ {
		response, err := q.transport.Do(ctx, httpclient.Request{
			Method: http.MethodPost, URL: q.path, Header: q.header, Body: body,
		})
		if err == nil {
			var receipt struct{ Failed int }
			if json.Unmarshal(response.Body, &receipt) == nil && receipt.Failed > 0 {
				return len(batch) - min(len(batch), receipt.Failed), errRejected
			}
			return len(batch), nil
		}
		status := response.Status
		if attempt == retries || ctx.Err() != nil || status != 0 && status != http.StatusTooManyRequests && status < 500 {
			return 0, err
		}
		wait := delay
		if hint := vendorwire.RetryAfter(response.Header.Get("Retry-After"), time.Now()); hint != nil {
			wait = min(*hint, time.Minute)
		}
		timer := time.NewTimer(wait)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return 0, ctx.Err()
		}
		delay = min(2*delay, time.Minute)
	}
}
