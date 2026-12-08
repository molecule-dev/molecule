package axiomwire

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"math"
	"net/http"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

var errClosed = errors.New("axiom: ingester is shut down")
var errRejected = errors.New("axiom: some events were rejected")

var diagnostics = slog.New(slog.NewTextHandler(os.Stderr, nil))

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
	stop   chan struct{}
	wake   chan struct{}
	gate   chan struct{}
	done   chan struct{}

	mu           sync.Mutex
	events       [][]byte
	bytesQueued  int
	inFlight     int
	counters     Stats
	closing      bool
	shutdownDone chan struct{}
	shutdownErr  error
	warnings     map[string]time.Time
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
		stop: make(chan struct{}), done: make(chan struct{}), shutdownDone: make(chan struct{}), warnings: make(map[string]time.Time),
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
		case <-q.stop:
			return
		case <-ticker.C:
		case <-q.wake:
		}
		q.mu.Lock()
		closing := q.closing
		q.mu.Unlock()
		if closing {
			return
		}
		_ = q.drain(q.life, q.retries, false)
	}
}

func (q *Ingester) Enqueue(payload analytics.Properties) {
	q.mu.Lock()
	if q.closing {
		q.counters.Dropped++
		q.mu.Unlock()
		return
	}
	q.mu.Unlock()
	stamped := make(analytics.Properties, len(q.stamp)+len(payload))
	maps.Copy(stamped, q.stamp)
	maps.Copy(stamped, payload)
	raw, invalid := q.prepare(stamped)
	q.mu.Lock()
	size := len(raw) + 1
	var reason string
	switch {
	case q.closing:
		reason = "closed"
	case raw == nil:
		reason = "invalid"
	case size > q.config.MaxBatchBytes:
		reason = "oversized"
	case len(q.events) >= q.config.MaxQueueEvents || size > q.config.MaxQueueBytes-q.bytesQueued:
		reason = "queue full"
	}
	if reason != "" {
		q.counters.Dropped++
		q.mu.Unlock()
		if reason != "closed" && (reason != "invalid" || invalid) {
			q.warn(reason, "Axiom dropped an event", map[string]any{"reason": reason})
		}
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
	q.mu.Unlock()
}

func (q *Ingester) prepare(stamped analytics.Properties) (raw []byte, invalid bool) {
	defer func() {
		if recover() != nil {
			raw, invalid = nil, true
		}
	}()
	if q.config.BeforeSend != nil {
		stamped = q.config.BeforeSend(stamped)
	}
	if stamped == nil {
		return nil, false
	}
	raw, err := SafeStringify(stamped)
	return raw, err != nil
}

func (q *Ingester) Flush(ctx context.Context) error {
	q.mu.Lock()
	closing := q.closing
	q.mu.Unlock()
	if closing {
		return errClosed
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(q.life, cancel)
	defer stop()
	return q.drain(ctx, q.retries, false)
}

func (q *Ingester) Shutdown(ctx context.Context) error {
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
	}
	q.mu.Lock()
	if q.closing {
		q.mu.Unlock()
		return q.awaitShutdown(ctx)
	}
	q.closing = true
	close(q.stop)
	pendingBefore, sentBefore := uint64(len(q.events)+q.inFlight), q.counters.Sent
	q.mu.Unlock()
	stop := context.AfterFunc(ctx, q.cancel)
	defer stop()
	var err error
	select {
	case <-q.done:
		err = q.drain(ctx, 0, true)
	case <-ctx.Done():
		err = ctx.Err()
	}
	q.cancel()
	<-q.done
	// An explicitly requested flush may still be releasing its canceled send.
	q.gate <- struct{}{}
	q.mu.Lock()
	q.counters.Dropped += uint64(len(q.events))
	lost := pendingBefore - min(pendingBefore, q.counters.Sent-sentBefore)
	q.events, q.bytesQueued = nil, 0
	q.shutdownErr = err
	close(q.shutdownDone)
	q.mu.Unlock()
	<-q.gate
	if lost > 0 {
		q.warn("shutdown", "Axiom shut down with undelivered events", map[string]any{"lost": lost, "pending": pendingBefore})
	}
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

func (q *Ingester) drain(ctx context.Context, retries int, final bool) error {
	select {
	case q.gate <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	var lost int
	defer func() {
		<-q.gate
		if lost > 0 && !final {
			q.warn("delivery", "Axiom could not deliver a batch", map[string]any{"lost": lost})
		}
	}()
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
		q.inFlight = 0
		q.mu.Unlock()
		if err != nil && firstError == nil {
			firstError = err
		}
		if err != nil && ctx.Err() == nil {
			lost += len(batch) - sent
			if !final && transient(err) {
				return firstError
			}
		}
		remaining -= len(batch)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return firstError
}

func transient(err error) bool {
	var failure *vendorwire.Failure
	return errors.As(err, &failure) && (failure.Status == 0 || failure.Status == http.StatusTooManyRequests || failure.Status >= 500)
}

func (q *Ingester) warn(category, message string, detail map[string]any) {
	now := time.Now()
	q.mu.Lock()
	if now.Sub(q.warnings[category]) < time.Minute {
		q.mu.Unlock()
		return
	}
	q.warnings[category] = now
	q.mu.Unlock()
	defer func() { _ = recover() }()
	if q.config.Warn != nil {
		q.config.Warn(message, detail)
		return
	}
	diagnostics.Warn(message, "detail", detail)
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
	q.inFlight = count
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
			if failed := failedEvents(response.Body, len(batch)); failed > 0 {
				return len(batch) - failed, errRejected
			}
			return len(batch), nil
		}
		status := response.Status
		if attempt == retries || ctx.Err() != nil || status != 0 && status != http.StatusTooManyRequests && status < 500 {
			return 0, err
		}
		wait := delay
		if status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable {
			if hint := RetryAfter(response.Header.Get("Retry-After"), time.Now()); hint != nil && *hint > 0 {
				wait = *hint
			}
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

func failedEvents(body []byte, batchSize int) int {
	var receipt struct{ Failed json.RawMessage }
	if json.Unmarshal(body, &receipt) != nil {
		return 0
	}
	count := string(receipt.Failed)
	if len(count) > 0 && count[0] == '"' {
		if json.Unmarshal(receipt.Failed, &count) != nil {
			return 0
		}
	}
	failed, err := strconv.ParseFloat(count, 64)
	if err != nil || math.IsNaN(failed) || math.IsInf(failed, 0) || failed < 1 {
		return 0
	}
	return int(min(float64(batchSize), failed))
}
