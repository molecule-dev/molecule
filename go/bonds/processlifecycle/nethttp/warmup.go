package nethttp

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

const (
	DefaultWarmupTimeout          = 45 * time.Second
	DefaultConsecutiveReadyPasses = 2
)

type WarmupGateOptions struct {
	Timeout           time.Duration
	ConsecutivePasses int
	Now               func() time.Time
	Logger            *slog.Logger
}

type WarmupRunOptions struct {
	Timeout time.Duration
	Logger  *slog.Logger
}

// WarmupGate runs initialization once per generation and tracks consecutive successful probes.
type WarmupGate struct {
	mu      sync.Mutex
	options WarmupGateOptions
	steps   []*registered[processlifecycle.WarmupStep]
	current *pass[processlifecycle.WarmupReport]
	settled bool
	streak  int
}

func NewWarmupGate(options WarmupGateOptions) (*WarmupGate, error) {
	if options.Timeout < 0 || options.ConsecutivePasses < 0 {
		return nil, errors.New("lifecycle: invalid warmup timeout or readiness probe count")
	}
	options.Timeout = fallback(options.Timeout, DefaultWarmupTimeout)
	if options.ConsecutivePasses == 0 {
		options.ConsecutivePasses = DefaultConsecutiveReadyPasses
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	if options.Logger == nil {
		options.Logger = slog.Default()
	}
	return &WarmupGate{options: options}, nil
}

func (g *WarmupGate) RegisterStep(step processlifecycle.WarmupStep) (func(), error) {
	return register(&g.mu, &g.steps, step.Name, step, step.Run != nil && step.Timeout >= 0)
}

// Run joins the active generation. Context cancellation only cancels this caller's wait.
func (g *WarmupGate) Run(ctx context.Context, extra []processlifecycle.WarmupStep, options WarmupRunOptions) (processlifecycle.WarmupReport, error) {
	current := g.start(extra, options)
	result, err := current.wait(ctx)
	result.Steps = slices.Clone(result.Steps)
	return result, err
}

func (g *WarmupGate) start(extra []processlifecycle.WarmupStep, options WarmupRunOptions) *pass[processlifecycle.WarmupReport] {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.current != nil {
		return g.current
	}
	steps := make([]*registered[processlifecycle.WarmupStep], 0, len(g.steps)+len(extra))
	steps = append(steps, g.steps...)
	for _, step := range extra {
		steps = append(steps, &registered[processlifecycle.WarmupStep]{value: step, turn: make(chan struct{}, 1)})
	}
	current := newPass[processlifecycle.WarmupReport]()
	g.current = &current
	current.start(func() processlifecycle.WarmupReport {
		report := g.runSteps(steps, options)
		g.mu.Lock()
		if g.current == &current {
			g.settled = true
		}
		g.mu.Unlock()
		return report
	})
	return &current
}

func (g *WarmupGate) runSteps(steps []*registered[processlifecycle.WarmupStep], options WarmupRunOptions) processlifecycle.WarmupReport {
	timeout := g.options.Timeout
	if options.Timeout > 0 {
		timeout = options.Timeout
	}
	logger := options.Logger
	if logger == nil {
		logger = g.options.Logger
	}
	start := g.options.Now()
	reports := make([]processlifecycle.StepReport, len(steps))
	var all sync.WaitGroup
	for index, entry := range steps {
		all.Go(func() {
			step := entry.value
			start := g.options.Now()
			report := processlifecycle.StepReport{Name: step.Name}
			if step.Run == nil || step.Timeout < 0 {
				report.Error = "invalid warmup step"
			} else {
				deadline := fallback(step.Timeout, timeout)
				_, expired, err := bounded(context.Background(), deadline, entry.turn, func(ctx context.Context) (struct{}, error) {
					return struct{}{}, step.Run(ctx)
				})
				report.OK, report.TimedOut = err == nil, expired
				if expired {
					report.Error = "timed out after " + strconv.FormatInt(deadline.Milliseconds(), 10) + "ms"
				} else if err != nil {
					report.Error = "step could not complete"
				}
			}
			report.DurationMS = g.options.Now().Sub(start).Milliseconds()
			if report.TimedOut {
				logger.Warn("Warm-up step timed out", "step", step.Name)
			} else if !report.OK {
				logger.Error("Warm-up step failed", "step", step.Name)
			}
			reports[index] = report
		})
	}
	all.Wait()
	return processlifecycle.WarmupReport{
		OK:         !slices.ContainsFunc(reports, func(report processlifecycle.StepReport) bool { return !report.OK }),
		DurationMS: g.options.Now().Sub(start).Milliseconds(),
		Steps:      reports,
	}
}

func (g *WarmupGate) IsSettled() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.settled
}

func (g *WarmupGate) MarkSettled() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.settled = true
}

func (g *WarmupGate) Observe(passing bool) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.settled || !passing {
		g.streak = 0
		return false
	}
	if g.streak < g.options.ConsecutivePasses {
		g.streak++
	}
	return g.streak == g.options.ConsecutivePasses
}

// Reset starts a fresh generation, retaining registered steps for its next Run.
func (g *WarmupGate) Reset() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.current, g.settled, g.streak = nil, false, 0
}
