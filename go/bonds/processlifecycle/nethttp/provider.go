// Package nethttp supplies process lifecycle management for Go HTTP servers.
package nethttp

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

type Config struct {
	CheckTimeout      time.Duration
	HookTimeout       time.Duration
	WarmupTimeout     time.Duration
	ConsecutiveProbes int
}

type Provider struct {
	config   Config
	started  time.Time
	mu       sync.Mutex
	state    processlifecycle.State
	reason   string
	passing  int
	requests int
	idle     chan struct{}
	ready    []*registered[processlifecycle.Check]
	live     []*registered[processlifecycle.Check]
	warmup   []*registered[processlifecycle.WarmupStep]
	drain    []*registered[processlifecycle.DrainHook]
	shutdown []*registered[processlifecycle.ShutdownHook]
	warmed   pass[processlifecycle.WarmupReport]
	drained  pass[[]processlifecycle.StepReport]
	stopped  pass[processlifecycle.ShutdownReport]
}

var _ processlifecycle.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.CheckTimeout == 0 {
		config.CheckTimeout = 2 * time.Second
	}
	if config.HookTimeout == 0 {
		config.HookTimeout = 10 * time.Second
	}
	if config.WarmupTimeout == 0 {
		config.WarmupTimeout = 45 * time.Second
	}
	if config.ConsecutiveProbes == 0 {
		config.ConsecutiveProbes = 2
	}
	if config.CheckTimeout < 0 || config.HookTimeout < 0 || config.WarmupTimeout < 0 || config.ConsecutiveProbes < 1 || config.ConsecutiveProbes > 1_000 {
		return nil, errors.New("lifecycle: invalid timeout or readiness probe count")
	}
	idle := make(chan struct{})
	close(idle)
	return &Provider{config: config, started: time.Now(), state: processlifecycle.Starting, idle: idle,
		warmed: newPass[processlifecycle.WarmupReport](), drained: newPass[[]processlifecycle.StepReport](),
		stopped: newPass[processlifecycle.ShutdownReport]()}, nil
}

func (p *Provider) State() processlifecycle.State {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.state
}

func (p *Provider) MarkReady() {
	p.mu.Lock()
	if p.state == processlifecycle.Starting {
		p.state = processlifecycle.Ready
	}
	p.mu.Unlock()
	p.startWarmup()
}

func (p *Provider) IsDraining() bool { return isDraining(p.State()) }

func isDraining(state processlifecycle.State) bool {
	return state == processlifecycle.Draining || state == processlifecycle.Stopped
}

func (p *Provider) StartDraining(reason string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !isDraining(p.state) {
		p.state, p.reason, p.passing = processlifecycle.Draining, reason, 0
	}
}

func (p *Provider) BeginRequest() func() {
	p.mu.Lock()
	if p.requests == 0 {
		p.idle = make(chan struct{})
	}
	p.requests++
	p.mu.Unlock()
	return sync.OnceFunc(func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.requests--
		if p.requests == 0 {
			close(p.idle)
		}
	})
}

func (p *Provider) InFlightRequests() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.requests
}

func (p *Provider) WaitForRequestsToDrain(ctx context.Context) bool {
	for {
		p.mu.Lock()
		count, idle := p.requests, p.idle
		p.mu.Unlock()
		if count == 0 {
			return true
		}
		select {
		case <-ctx.Done():
			return p.InFlightRequests() == 0
		case <-idle:
		}
	}
}

type registered[T any] struct {
	name  string
	value T
	turn  chan struct{}
}

func register[T any](mu *sync.Mutex, entries *[]*registered[T], name string, value T, valid bool) (func(), error) {
	if !valid || strings.TrimSpace(name) == "" {
		return nil, errors.New("lifecycle: registration requires a name, callback and valid timeout")
	}
	entry := &registered[T]{name: name, value: value, turn: make(chan struct{}, 1)}
	mu.Lock()
	index := slices.IndexFunc(*entries, func(existing *registered[T]) bool { return existing.name == name })
	if index >= 0 {
		(*entries)[index] = entry
	} else {
		*entries = append(*entries, entry)
	}
	mu.Unlock()
	return sync.OnceFunc(func() {
		mu.Lock()
		defer mu.Unlock()
		*entries = slices.DeleteFunc(*entries, func(existing *registered[T]) bool { return existing == entry })
	}), nil
}

func (p *Provider) RegisterReadinessCheck(check processlifecycle.Check) (func(), error) {
	if check.Critical != nil {
		critical := *check.Critical
		check.Critical = &critical
	}
	return register(&p.mu, &p.ready, check.Name, check, check.Run != nil && check.Timeout >= 0)
}

func (p *Provider) RegisterLivenessCheck(check processlifecycle.Check) (func(), error) {
	if check.Critical != nil {
		critical := *check.Critical
		check.Critical = &critical
	}
	return register(&p.mu, &p.live, check.Name, check, check.Run != nil && check.Timeout >= 0)
}

func (p *Provider) RegisterWarmupStep(step processlifecycle.WarmupStep) (func(), error) {
	return register(&p.mu, &p.warmup, step.Name, step, step.Run != nil && step.Timeout >= 0)
}

func (p *Provider) RegisterDrainHook(hook processlifecycle.DrainHook) (func(), error) {
	return register(&p.mu, &p.drain, hook.Name, hook, hook.Run != nil && hook.Timeout >= 0)
}

func (p *Provider) RegisterShutdownHook(hook processlifecycle.ShutdownHook) (func(), error) {
	return register(&p.mu, &p.shutdown, hook.Name, hook, hook.Run != nil && hook.Timeout >= 0)
}

func snapshot[T any](mu *sync.Mutex, entries *[]*registered[T]) []*registered[T] {
	mu.Lock()
	defer mu.Unlock()
	return slices.Clone(*entries)
}

func (p *Provider) IsWarm() bool { return p.warmed.finished() }

func (p *Provider) IsReady(ctx context.Context) processlifecycle.ReadinessReport {
	checks, passing := []processlifecycle.CheckReport{}, false
	state := p.State()
	if !isDraining(state) {
		checks, passing = p.runChecks(ctx, snapshot(&p.mu, &p.ready))
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	warm, draining := p.IsWarm(), isDraining(p.state)
	if warm && p.state == processlifecycle.Ready && passing && ctx.Err() == nil {
		p.passing = min(p.passing+1, p.config.ConsecutiveProbes)
	} else {
		p.passing = 0
	}
	if draining {
		checks = []processlifecycle.CheckReport{}
	}
	return processlifecycle.ReadinessReport{Ready: p.passing >= p.config.ConsecutiveProbes, State: p.state, Draining: draining,
		Warm: warm, InFlightRequests: p.requests, Checks: checks}
}

func (p *Provider) IsLive(ctx context.Context) processlifecycle.LivenessReport {
	if p.State() == processlifecycle.Stopped {
		return processlifecycle.LivenessReport{State: processlifecycle.Stopped, UptimeMS: time.Since(p.started).Milliseconds(), Checks: []processlifecycle.CheckReport{}}
	}
	checks, passing := p.runChecks(ctx, snapshot(&p.mu, &p.live))
	state := p.State()
	return processlifecycle.LivenessReport{Live: state != processlifecycle.Stopped && passing && ctx.Err() == nil,
		State: state, UptimeMS: time.Since(p.started).Milliseconds(), Checks: checks}
}

func (p *Provider) runChecks(ctx context.Context, entries []*registered[processlifecycle.Check]) ([]processlifecycle.CheckReport, bool) {
	reports := make([]processlifecycle.CheckReport, len(entries))
	var all sync.WaitGroup
	for index, entry := range entries {
		all.Go(func() {
			start, check := time.Now(), entry.value
			value, timedOut, err := bounded(ctx, fallback(check.Timeout, p.config.CheckTimeout), entry.turn, func(ctx context.Context) (processlifecycle.CheckResult, error) {
				return check.Run(ctx), nil
			})
			if err != nil && !timedOut {
				value.Detail = "check could not complete"
			}
			reports[index] = processlifecycle.CheckReport{Name: check.Name, OK: value.OK && err == nil,
				Critical: check.Critical == nil || *check.Critical, DurationMS: time.Since(start).Milliseconds(), Detail: value.Detail, TimedOut: timedOut}
		})
	}
	all.Wait()
	passing := !slices.ContainsFunc(reports, func(report processlifecycle.CheckReport) bool { return report.Critical && !report.OK })
	return reports, passing
}
