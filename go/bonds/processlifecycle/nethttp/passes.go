package nethttp

import (
	"cmp"
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

type pass[T any] struct {
	once  sync.Once
	done  chan struct{}
	value T
}

func newPass[T any]() pass[T] { return pass[T]{done: make(chan struct{})} }

func (p *pass[T]) start(work func() T) {
	p.once.Do(func() {
		go func() {
			p.value = work()
			close(p.done)
		}()
	})
}

func (p *pass[T]) finished() bool {
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

func (p *pass[T]) wait(ctx context.Context) (T, error) {
	if p.finished() {
		return p.value, nil
	}
	select {
	case <-p.done:
		return p.value, nil
	case <-ctx.Done():
		var zero T
		return zero, ctx.Err()
	}
}

func (p *Provider) startWarmup() {
	steps := snapshot(&p.mu, &p.warmup)
	p.warmed.start(func() processlifecycle.WarmupReport {
		start := time.Now()
		result := processlifecycle.WarmupReport{OK: true, Steps: make([]processlifecycle.StepReport, 0, len(steps))}
		for _, entry := range steps {
			step := entry.value
			report := runStep(step.Name, fallback(step.Timeout, p.config.WarmupTimeout), entry.turn, step.Run)
			result.Steps = append(result.Steps, report)
			result.OK = result.OK && report.OK
		}
		result.DurationMS = time.Since(start).Milliseconds()
		return result
	})
}

func (p *Provider) RunWarmup(ctx context.Context) (processlifecycle.WarmupReport, error) {
	p.startWarmup()
	result, err := p.warmed.wait(ctx)
	result.Steps = slices.Clone(result.Steps)
	return result, err
}

func (p *Provider) RunDrainHooks(ctx context.Context, reason string) ([]processlifecycle.StepReport, error) {
	entries := snapshot(&p.mu, &p.drain)
	p.drained.start(func() []processlifecycle.StepReport {
		slices.SortStableFunc(entries, func(a, b *registered[processlifecycle.DrainHook]) int {
			return cmp.Compare(a.value.Order, b.value.Order)
		})
		reports := make([]processlifecycle.StepReport, 0, len(entries))
		for _, entry := range entries {
			hook := entry.value
			reports = append(reports, runStep(hook.Name, fallback(hook.Timeout, p.config.HookTimeout), entry.turn,
				func(ctx context.Context) error { return hook.Run(ctx, reason) }))
		}
		return reports
	})
	reports, err := p.drained.wait(ctx)
	return slices.Clone(reports), err
}

func (p *Provider) RunShutdownHooks(ctx context.Context, reason string) (processlifecycle.ShutdownReport, error) {
	p.StartDraining(reason)
	entries := snapshot(&p.mu, &p.shutdown)
	p.stopped.start(func() processlifecycle.ShutdownReport {
		start := time.Now()
		p.mu.Lock()
		report := processlifecycle.ShutdownReport{State: processlifecycle.Stopped, Reason: p.reason, InFlightAtStart: p.requests,
			Hooks: make([]processlifecycle.StepReport, 0, len(entries))}
		p.mu.Unlock()
		slices.SortStableFunc(entries, func(a, b *registered[processlifecycle.ShutdownHook]) int {
			return cmp.Compare(a.value.Order, b.value.Order)
		})
		for _, entry := range entries {
			hook := entry.value
			report.Hooks = append(report.Hooks, runStep(hook.Name, fallback(hook.Timeout, p.config.HookTimeout), entry.turn, hook.Run))
		}
		p.mu.Lock()
		p.state = processlifecycle.Stopped
		p.mu.Unlock()
		report.DurationMS = time.Since(start).Milliseconds()
		return report
	})
	result, err := p.stopped.wait(ctx)
	result.Hooks = slices.Clone(result.Hooks)
	return result, err
}

func runStep(name string, timeout time.Duration, turn chan struct{}, work func(context.Context) error) processlifecycle.StepReport {
	start := time.Now()
	_, timedOut, err := bounded(context.Background(), timeout, turn, func(ctx context.Context) (struct{}, error) { return struct{}{}, work(ctx) })
	report := processlifecycle.StepReport{Name: name, OK: err == nil, DurationMS: time.Since(start).Milliseconds(), TimedOut: timedOut}
	if err != nil && !timedOut {
		report.Error = "step could not complete"
	}
	return report
}

func fallback(value, defaultValue time.Duration) time.Duration {
	if value != 0 {
		return value
	}
	return defaultValue
}

var errCallbackPanic = errors.New("lifecycle callback panicked")

func bounded[T any](ctx context.Context, timeout time.Duration, turn chan struct{}, work func(context.Context) (T, error)) (T, bool, error) {
	var zero T
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	select {
	case turn <- struct{}{}:
	case <-ctx.Done():
		return zero, errors.Is(ctx.Err(), context.DeadlineExceeded), ctx.Err()
	}
	type outcome struct {
		value T
		err   error
	}
	result := make(chan outcome, 1)
	go func() {
		var value outcome
		defer func() {
			if recover() != nil {
				value.err = errCallbackPanic
			}
			<-turn
			result <- value
		}()
		if value.err = ctx.Err(); value.err == nil {
			value.value, value.err = work(ctx)
		}
	}()
	select {
	case value := <-result:
		if err := ctx.Err(); err != nil {
			return zero, errors.Is(err, context.DeadlineExceeded), err
		}
		return value.value, false, value.err
	case <-ctx.Done():
		return zero, errors.Is(ctx.Err(), context.DeadlineExceeded), ctx.Err()
	}
}
