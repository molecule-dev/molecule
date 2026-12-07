// Package requestanalytics emits bounded, best-effort request metrics.
package requestanalytics

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/logger"
)

type Config struct {
	ExcludePaths []string
	QueueSize    int
	SendTimeout  time.Duration
	Logger       logger.Logger
}

type Middleware struct {
	sink    analytics.Tracker
	config  Config
	exclude map[string]bool
	life    context.Context
	cancel  context.CancelFunc
	queue   chan analytics.Event
	done    chan struct{}
	dropped atomic.Uint64
	mu      sync.RWMutex
	closed  bool
}

// New starts one sender. Call Shutdown during graceful server shutdown.
func New(sink analytics.Tracker, config Config) (*Middleware, error) {
	if sink == nil || config.QueueSize < 0 || config.SendTimeout < 0 {
		return nil, errors.New("request analytics: invalid tracker, queue size or timeout")
	}
	if config.QueueSize == 0 {
		config.QueueSize = 128
	}
	if config.SendTimeout == 0 {
		config.SendTimeout = 2 * time.Second
	}
	if config.ExcludePaths == nil {
		config.ExcludePaths = []string{"/health", "/health/live", "/health/ready"}
	}
	exclude := make(map[string]bool, len(config.ExcludePaths))
	for _, path := range config.ExcludePaths {
		exclude[path] = true
	}
	life, cancel := context.WithCancel(context.Background())
	m := &Middleware{sink: sink, config: config, exclude: exclude, life: life, cancel: cancel,
		queue: make(chan analytics.Event, config.QueueSize), done: make(chan struct{})}
	go m.send()
	return m, nil
}

// Wrap captures a registered route pattern. Raw URLs and paths can contain
// personal identifiers or authentication tokens and are excluded by default.
func (m *Middleware) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if m.exclude[r.URL.Path] {
			next.ServeHTTP(w, r)
			return
		}
		start := time.Now()
		writer := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
		next.ServeHTTP(writer, r)
		pattern := ""
		if route := chi.RouteContext(r.Context()); route != nil {
			pattern = route.RoutePattern()
		}
		if m.exclude[pattern] {
			return
		}
		status := writer.Status()
		if status == 0 {
			status = http.StatusOK
		}
		method := r.Method
		if method == "" {
			method = "UNKNOWN"
		}
		m.enqueue(analytics.Event{Name: "api.request", Properties: analytics.Properties{
			"method": method, "path": pattern, "status": status, "duration_ms": time.Since(start).Milliseconds(),
		}})
	})
}

// Dropped reports events omitted after a full queue, shutdown, or send error.
func (m *Middleware) Dropped() uint64 { return m.dropped.Load() }

// Shutdown drains the queue until ctx expires and cancels in-flight sends
// when the deadline is reached. The configured tracker must honor context.
func (m *Middleware) Shutdown(ctx context.Context) error {
	m.mu.Lock()
	if !m.closed {
		m.closed = true
		close(m.queue)
	}
	m.mu.Unlock()
	select {
	case <-m.done:
		m.cancel()
		return nil
	case <-ctx.Done():
		m.cancel()
		return ctx.Err()
	}
}

func (m *Middleware) enqueue(event analytics.Event) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if !m.closed {
		select {
		case m.queue <- event:
			return
		default:
		}
	}
	m.dropped.Add(1)
}

func (m *Middleware) send() {
	defer close(m.done)
	for event := range m.queue {
		if m.life.Err() != nil {
			m.dropped.Add(1)
			continue
		}
		ctx, cancel := context.WithTimeout(m.life, m.config.SendTimeout)
		err := m.sink.Track(ctx, event)
		cancel()
		if err != nil {
			m.dropped.Add(1)
			if m.config.Logger != nil {
				m.config.Logger.Log(m.life, logger.Debug, "api.request analytics track failed",
					logger.Field{Key: "method", Value: event.Properties["method"]},
					logger.Field{Key: "path", Value: event.Properties["path"]},
				)
			}
		}
	}
}
