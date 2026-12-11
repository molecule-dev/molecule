// Package requestanalytics emits bounded, best-effort request metrics.
package requestanalytics

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/logger"
)

type Config struct {
	ExcludePaths       []string
	IncludeRequestPath bool
	// RoutePatternPrefixes retain route patterns even when raw path reporting is enabled.
	RoutePatternPrefixes []string
	QueueSize            int
	SendTimeout          time.Duration
	Logger               logger.Logger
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
	config.RoutePatternPrefixes = slices.Clone(config.RoutePatternPrefixes)
	life, cancel := context.WithCancel(context.Background())
	m := &Middleware{sink: sink, config: config, exclude: exclude, life: life, cancel: cancel,
		queue: make(chan analytics.Event, config.QueueSize), done: make(chan struct{})}
	go m.send()
	return m, nil
}

// Wrap normally records registered route patterns. IncludeRequestPath explicitly
// selects the request pathname, which can include personal identifiers.
func (m *Middleware) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if m.exclude[r.URL.Path] {
			next.ServeHTTP(w, r)
			return
		}
		start := time.Now()
		writer := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
		next.ServeHTTP(writer, r)
		path := ""
		if route := chi.RouteContext(r.Context()); route != nil {
			path = route.RoutePattern()
		}
		if m.exclude[path] {
			return
		}
		if m.config.IncludeRequestPath && !slices.ContainsFunc(m.config.RoutePatternPrefixes, func(prefix string) bool {
			return strings.HasPrefix(r.URL.Path, prefix)
		}) {
			path = r.URL.Path
		}
		status := writer.Status()
		if status == 0 {
			status = http.StatusOK
		}
		method := r.Method
		if method == "" {
			method = "UNKNOWN"
		}
		m.Record(analytics.Event{Name: "api.request", Properties: analytics.Properties{
			"method": method, "path": path, "status": status, "duration_ms": time.Since(start).Milliseconds(),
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

// Record adds a best-effort event without blocking a request on the provider.
func (m *Middleware) Record(event analytics.Event) {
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
		err := track(ctx, m.sink, event)
		cancel()
		if err != nil {
			m.dropped.Add(1)
			if m.config.Logger != nil {
				logFailure(m.life, m.config.Logger, event)
			}
		}
	}
}

func track(ctx context.Context, sink analytics.Tracker, event analytics.Event) (err error) {
	defer func() {
		if recover() != nil {
			err = errors.New("request analytics: tracker panicked")
		}
	}()
	return sink.Track(ctx, event)
}

func logFailure(ctx context.Context, sink logger.Logger, event analytics.Event) {
	defer func() { _ = recover() }()
	sink.Log(ctx, logger.Debug, "api.request analytics track failed", logger.Field{Key: "event", Value: event.Name})
}
