// Package bullmq coordinates durable Redis schedules with Go job handlers.
package bullmq

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/cron"
	"github.com/molecule-dev/molecule/go/internal/bullmqbridge"
)

var ErrConfig = errors.New("bullmq cron: invalid configuration or schedule")
var identifier = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`)

type Config struct {
	RedisURL string `json:"-"`
	// Connection supplies fields that are absent from RedisURL.
	Connection     *RedisConnectionOptions `json:"-"`
	TLS            *TLSOptions             `json:"-"`
	QueueName      string
	Prefix         string
	Timezone       string
	NodeDir        string
	Concurrency    int
	RequestTimeout time.Duration
	HandlerTimeout time.Duration
	// OnError receives sanitized Redis connection diagnostics from the async worker.
	OnError func(error) `json:"-"`
}

func (Config) String() string       { return "BullMQ cron configuration" }
func (cfg Config) GoString() string { return cfg.String() }

type registered struct {
	job     cron.Job
	fn      func(context.Context) error
	options cron.Options
	running int
}

type Provider struct {
	remote           bridgeTransport
	life             context.Context
	stop             context.CancelFunc
	zone             string
	connectionErrors chan error
	requestTimeout   time.Duration
	handlerTimeout   time.Duration
	ops              sync.Mutex
	mu               sync.Mutex
	jobs             map[string]*registered
	jobOrder         []string
	closed           bool
	closeDone        chan struct{}
	closeErr         error
}

var _ cron.Provider = (*Provider)(nil)

func New(ctx context.Context, cfg Config) (*Provider, error) {
	if cfg.RedisURL == "" && cfg.Connection == nil {
		cfg.RedisURL = os.Getenv("REDIS_URL")
	}
	address, err := resolveRedisURL(cfg.RedisURL, cfg.Connection)
	if err != nil {
		return nil, err
	}
	tlsOptions := cfg.TLS
	if tlsOptions == nil && cfg.Connection != nil {
		tlsOptions = cfg.Connection.TLS
	}
	security, err := redisTLS(tlsOptions)
	if err != nil {
		return nil, err
	}
	if cfg.QueueName == "" {
		cfg.QueueName = "molecule-cron"
	}
	if cfg.Prefix == "" {
		cfg.Prefix = "bull"
	}
	if cfg.Timezone == "" {
		cfg.Timezone = "UTC"
	}
	if _, err := time.LoadLocation(cfg.Timezone); err != nil || !identifier.MatchString(cfg.QueueName) || !identifier.MatchString(cfg.Prefix) ||
		cfg.Concurrency < 0 || cfg.Concurrency > 32 || cfg.RequestTimeout < 0 || cfg.HandlerTimeout < 0 || cfg.HandlerTimeout > 24*time.Hour {
		return nil, ErrConfig
	}
	if cfg.Concurrency == 0 {
		cfg.Concurrency = 1
	}
	if cfg.RequestTimeout == 0 {
		cfg.RequestTimeout = 10 * time.Second
	}
	if cfg.HandlerTimeout == 0 {
		cfg.HandlerTimeout = 2 * time.Minute
	}
	if cfg.NodeDir == "" {
		cfg.NodeDir = os.Getenv("MOLECULE_BULLMQ_NODE_DIR")
	}
	directory, err := filepath.Abs(cfg.NodeDir)
	if err != nil {
		return nil, ErrConfig
	}
	life, stop := context.WithCancel(context.Background())
	provider := &Provider{life: life, stop: stop, zone: cfg.Timezone, requestTimeout: cfg.RequestTimeout, handlerTimeout: cfg.HandlerTimeout,
		jobs: make(map[string]*registered)}
	if cfg.OnError != nil {
		provider.connectionErrors = make(chan error, 3)
		go provider.watchConnectionErrors(cfg.OnError)
	}
	remote, err := startBridge(life, directory, provider.onTick, provider.onConnectionError)
	if err != nil {
		stop()
		return nil, err
	}
	provider.mu.Lock()
	provider.remote = remote
	provider.mu.Unlock()
	config := map[string]any{"redis": address, "queue": cfg.QueueName, "prefix": cfg.Prefix, "concurrency": cfg.Concurrency,
		"handlerTimeout": max(1, cfg.HandlerTimeout.Milliseconds()), "reportConnectionErrors": cfg.OnError != nil}
	if security != nil {
		config["tls"] = security
	}
	if _, err := provider.request(ctx, map[string]any{"op": "init", "config": config}); err != nil {
		stop()
		return nil, err
	}
	return provider, nil
}

func (p *Provider) onConnectionError(source string) {
	var err error
	switch source {
	case "redis_connection":
		err = errors.New("bullmq cron: Redis connection is unavailable")
	case "redis_queue":
		err = errors.New("bullmq cron: Redis queue is unavailable")
	case "redis_worker":
		err = errors.New("bullmq cron: Redis worker is unavailable")
	default:
		return
	}
	select {
	case p.connectionErrors <- err:
	default:
	}
}

func (p *Provider) watchConnectionErrors(report func(error)) {
	for {
		select {
		case <-p.life.Done():
			return
		case err := <-p.connectionErrors:
			func() {
				defer func() { _ = recover() }()
				report(err)
			}()
		}
	}
}

func (p *Provider) request(ctx context.Context, fields map[string]any) (response, error) {
	ctx, cancel := context.WithTimeout(ctx, p.requestTimeout)
	defer cancel()
	reply, err := p.remote.Invoke(ctx, fields)
	if errors.Is(err, bullmqbridge.ErrUnavailable) || err == nil && !reply.OK {
		return response{}, errBridge
	}
	return reply, err
}

func (p *Provider) Schedule(ctx context.Context, name, expression string, fn func(context.Context) error, options cron.Options) (string, error) {
	if !identifier.MatchString(name) || fn == nil || strings.TrimSpace(expression) == "" || len(expression) > 240 ||
		options.MaxRuns < 0 || !options.End.IsZero() && !options.Start.IsZero() && !options.End.After(options.Start) {
		return "", ErrConfig
	}
	zone := options.Timezone
	if zone == "" {
		zone = p.zone
	}
	if _, err := time.LoadLocation(zone); err != nil {
		return "", ErrConfig
	}
	repeat := map[string]any{"pattern": expression, "tz": zone}
	if options.MaxRuns > 0 {
		repeat["limit"] = options.MaxRuns
	}
	if !options.Start.IsZero() {
		repeat["startDate"] = options.Start.UnixMilli()
	}
	if !options.End.IsZero() {
		repeat["endDate"] = options.End.UnixMilli()
	}
	entry := &registered{job: cron.Job{ID: name, Name: name, Expression: expression, Status: cron.Active}, fn: fn, options: options}
	if err := p.register(ctx, entry, repeat); err != nil {
		return "", err
	}
	if options.RunOnInit {
		return name, p.RunNow(ctx, name)
	}
	return name, nil
}

func (p *Provider) register(ctx context.Context, entry *registered, repeat map[string]any) error {
	p.ops.Lock()
	defer p.ops.Unlock()
	name := entry.job.ID
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return cron.ErrClosed
	}
	prior := p.jobs[name]
	p.jobs[name] = entry
	p.mu.Unlock()
	result, err := p.request(ctx, map[string]any{"op": "schedule", "name": name, "repeat": repeat})
	p.mu.Lock()
	defer p.mu.Unlock()
	if err != nil {
		if prior == nil {
			delete(p.jobs, name)
		} else {
			p.jobs[name] = prior
		}
		return err
	}
	if result.Result.Paused {
		entry.job.Status = cron.Paused
	}
	if prior == nil {
		p.jobOrder = append(p.jobOrder, name)
	}
	return nil
}

func (p *Provider) onTick(tick, name string) {
	go func() {
		p.mu.Lock()
		remote := p.remote
		p.mu.Unlock()
		if remote == nil {
			return
		}
		err := p.execute(p.life, name, true)
		ctx, cancel := context.WithTimeout(p.life, p.requestTimeout)
		defer cancel()
		_ = remote.Write(ctx, map[string]any{"ack": tick, "ok": err == nil || errors.Is(err, cron.ErrBusy) || errors.Is(err, cron.ErrComplete) || errors.Is(err, cron.ErrNotFound)})
	}()
}

func (p *Provider) execute(ctx context.Context, name string, scheduled bool) error {
	p.mu.Lock()
	if p.closed && !scheduled || ctx.Err() != nil {
		p.mu.Unlock()
		if err := ctx.Err(); err != nil {
			return err
		}
		return cron.ErrClosed
	}
	entry := p.jobs[name]
	if entry == nil {
		p.mu.Unlock()
		return cron.ErrNotFound
	}
	if entry.options.MaxRuns > 0 && entry.job.RunCount >= entry.options.MaxRuns {
		p.mu.Unlock()
		return cron.ErrComplete
	}
	if entry.options.NoOverlap && entry.running != 0 {
		p.mu.Unlock()
		return cron.ErrBusy
	}
	if scheduled {
		entry.job.Status = cron.Active
	}
	entry.running++
	entry.job.RunCount++
	entry.job.LastRun = time.Now().UTC()
	p.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, p.handlerTimeout)
	defer cancel()
	stop := context.AfterFunc(p.life, cancel)
	defer stop()
	err := invoke(ctx, entry.fn)
	p.mu.Lock()
	entry.running--
	if entry.options.MaxRuns > 0 && entry.job.RunCount >= entry.options.MaxRuns && entry.running == 0 {
		entry.job.Status = cron.Completed
		entry.job.NextRun = time.Time{}
	}
	p.mu.Unlock()
	return err
}

func invoke(ctx context.Context, fn func(context.Context) error) (err error) {
	defer func() {
		if recover() != nil {
			err = errors.New("cron: handler panicked")
		}
	}()
	return fn(ctx)
}

func (p *Provider) RunNow(ctx context.Context, name string) error { return p.execute(ctx, name, false) }

func (p *Provider) List() []cron.Job {
	jobs, _ := p.ListContext(p.life)
	return jobs
}

// ListContext refreshes locally registered jobs from Redis. If Redis is
// unavailable, it returns the last known jobs and the refresh error.
func (p *Provider) ListContext(ctx context.Context) ([]cron.Job, error) {
	p.ops.Lock()
	defer p.ops.Unlock()
	p.mu.Lock()
	names := slices.Clone(p.jobOrder)
	closed := p.closed
	p.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, p.requestTimeout)
	defer cancel()
	var refreshError error
	if closed {
		refreshError = cron.ErrClosed
	}
	for group := range slices.Chunk(names, 64) {
		if refreshError != nil {
			break
		}
		result, err := p.request(ctx, map[string]any{"op": "list", "names": group})
		if err != nil {
			refreshError = err
			break
		}
		if len(result.Result.Jobs) != len(group) {
			refreshError = errBridge
			break
		}
		p.mu.Lock()
		for i, name := range group {
			entry := p.jobs[name]
			if entry.job.Status == cron.Completed {
				continue
			}
			state := result.Result.Jobs[i]
			entry.job.Status, entry.job.NextRun = cron.Active, time.Time{}
			if state.Paused {
				entry.job.Status = cron.Paused
			} else if state.Next > 0 {
				entry.job.NextRun = time.UnixMilli(state.Next).UTC()
			}
		}
		p.mu.Unlock()
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	jobs := make([]cron.Job, 0, len(names))
	for _, name := range names {
		jobs = append(jobs, p.jobs[name].job)
	}
	return jobs, refreshError
}

func (p *Provider) Cancel(name string) error {
	return p.alter(name, "cancel", "")
}

func (p *Provider) Pause(name string) error {
	return p.alter(name, "pause", cron.Paused)
}

func (p *Provider) Resume(name string) error {
	return p.alter(name, "resume", cron.Active)
}

func (p *Provider) alter(name, operation string, state cron.Status) error {
	if !identifier.MatchString(name) {
		return ErrConfig
	}
	p.ops.Lock()
	defer p.ops.Unlock()
	p.mu.Lock()
	closed, entry := p.closed, p.jobs[name]
	p.mu.Unlock()
	if closed {
		return cron.ErrClosed
	}
	if entry == nil && operation != "cancel" {
		return cron.ErrNotFound
	}
	result, err := p.request(p.life, map[string]any{"op": operation, "name": name})
	if err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if operation == "cancel" {
		if entry == nil && !result.Result.Removed {
			return cron.ErrNotFound
		}
		delete(p.jobs, name)
		p.jobOrder = slices.DeleteFunc(p.jobOrder, func(id string) bool { return id == name })
	} else if entry.job.Status != cron.Completed {
		entry.job.Status = state
	}
	return nil
}

func (p *Provider) Close(ctx context.Context) error {
	p.ops.Lock()
	p.mu.Lock()
	if p.closed {
		done := p.closeDone
		p.mu.Unlock()
		p.ops.Unlock()
		select {
		case <-done:
			return p.closeErr
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	p.closed = true
	p.closeDone = make(chan struct{})
	p.mu.Unlock()
	p.ops.Unlock()
	// Keep the bridge alive until BullMQ records the in-flight handler outcomes.
	// Closing the provider's context below forces cleanup if the drain times out.
	_, err := p.request(ctx, map[string]any{"op": "close"})
	p.stop()
	p.closeErr = err
	close(p.closeDone)
	return err
}
