// Package inprocess aggregates named health checks with bounded concurrency.
package inprocess

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/monitoring"
)

type Config struct {
	CheckTimeout  time.Duration
	MaxChecks     int
	MaxConcurrent int
	Logger        logger.Logger
}

type Provider struct {
	limits               Config
	work                 chan struct{}
	mu                   sync.Mutex
	checks               map[string]monitoring.Check
	order                []string
	latest               *monitoring.Health
	requested, published uint64
}

var _ monitoring.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.CheckTimeout < 0 || config.MaxChecks < 0 || config.MaxConcurrent < 0 {
		return nil, errors.New("monitoring: invalid provider configuration")
	}
	if config.CheckTimeout == 0 {
		config.CheckTimeout = 10 * time.Second
	}
	if config.MaxChecks == 0 {
		config.MaxChecks = 128
	}
	if config.MaxConcurrent == 0 {
		config.MaxConcurrent = 16
	}
	return &Provider{limits: config, work: make(chan struct{}, config.MaxConcurrent), checks: make(map[string]monitoring.Check)}, nil
}

func (p *Provider) Register(check monitoring.Check) error {
	if strings.TrimSpace(check.Name) == "" || strings.TrimSpace(check.Category) == "" || check.Run == nil {
		return errors.New("monitoring: a check requires a name, category and handler")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, ok := p.checks[check.Name]; !ok {
		if len(p.checks) >= p.limits.MaxChecks {
			return errors.New("monitoring: check capacity reached")
		}
		p.order = append(p.order, check.Name)
	}
	p.checks[check.Name] = check
	return nil
}

func (p *Provider) Deregister(name string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, ok := p.checks[name]; !ok {
		return false
	}
	delete(p.checks, name)
	p.order = slices.DeleteFunc(p.order, func(check string) bool { return check == name })
	return true
}

func (p *Provider) Registered() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string{}, p.order...)
}

func (p *Provider) Latest() (monitoring.Health, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.latest == nil {
		return monitoring.Health{}, false
	}
	return copyHealth(*p.latest), true
}

func (p *Provider) RunAll(ctx context.Context) (monitoring.Health, error) {
	if err := ctx.Err(); err != nil {
		return monitoring.Health{}, err
	}
	p.mu.Lock()
	p.requested++
	run := p.requested
	checks := make([]monitoring.Check, 0, len(p.order))
	for _, name := range p.order {
		checks = append(checks, p.checks[name])
	}
	p.mu.Unlock()
	started := time.Now().UTC()
	collected := make(chan monitoring.Entry, len(checks))
	for _, check := range checks {
		go func() { collected <- p.runOne(ctx, check) }()
	}
	health := monitoring.Health{Status: monitoring.Operational, Checks: make(map[string]monitoring.Entry, len(checks)), Timestamp: iso(started)}
	for range checks {
		entry := <-collected
		health.Checks[entry.Name] = entry
		if entry.Status == monitoring.Down || entry.Status == monitoring.Degraded && health.Status == monitoring.Operational {
			health.Status = entry.Status
		}
	}
	if err := ctx.Err(); err != nil {
		return monitoring.Health{}, err
	}
	p.publish(ctx, run, health, checks)
	return health, nil
}

func (p *Provider) runOne(ctx context.Context, check monitoring.Check) monitoring.Entry {
	started := time.Now()
	entry := monitoring.Entry{Name: check.Name, Category: check.Category, CheckedAt: iso(started)}
	deadline, cancel := context.WithTimeout(ctx, p.limits.CheckTimeout)
	defer cancel()
	timeout := monitoring.Result{Status: monitoring.Down,
		Message: fmt.Sprintf("Check timed out after %dms.", p.limits.CheckTimeout.Milliseconds())}
	outcome := timeout
	select {
	case p.work <- struct{}{}:
		results := make(chan monitoring.Result, 1)
		go func() {
			defer func() { <-p.work }()
			results <- invoke(deadline, check)
		}()
		select {
		case result := <-results:
			if deadline.Err() == nil {
				outcome = result
			}
		case <-deadline.Done():
		}
	case <-deadline.Done():
	}
	entry.Status, entry.Message = outcome.Status, outcome.Message
	entry.LatencyMS = time.Since(started).Milliseconds()
	if outcome.LatencyMS != nil && *outcome.LatencyMS >= 0 {
		entry.LatencyMS = *outcome.LatencyMS
	}
	return entry
}

func invoke(ctx context.Context, check monitoring.Check) (result monitoring.Result) {
	failure := monitoring.Result{Status: monitoring.Down, Message: "Health check failed."}
	defer func() {
		if recover() != nil {
			result = failure
		}
	}()
	value, err := check.Run(ctx)
	if err != nil {
		return failure
	}
	switch value.Status {
	case monitoring.Operational, monitoring.Degraded, monitoring.Down:
		return value
	default:
		return failure
	}
}

func (p *Provider) publish(ctx context.Context, run uint64, health monitoring.Health, checks []monitoring.Check) {
	p.mu.Lock()
	if run <= p.published {
		p.mu.Unlock()
		return
	}
	var previous map[string]monitoring.Entry
	if p.latest != nil {
		previous = p.latest.Checks
	}
	snapshot := copyHealth(health)
	p.latest, p.published = &snapshot, run
	p.mu.Unlock()
	if p.limits.Logger == nil {
		return
	}
	for _, check := range checks {
		entry := health.Checks[check.Name]
		old, present := previous[check.Name]
		level := logger.Debug
		switch {
		case entry.Status != monitoring.Operational && entry.Status != old.Status:
			level = logger.Warn
		case entry.Status == monitoring.Operational && present && old.Status != monitoring.Operational:
			level = logger.Info
		case entry.Status == monitoring.Operational:
			continue
		}
		p.limits.Logger.Log(ctx, level, "health check status", logger.Field{Key: "name", Value: entry.Name},
			logger.Field{Key: "status", Value: entry.Status})
	}
	p.limits.Logger.Log(ctx, logger.Debug, "health checks completed", logger.Field{Key: "status", Value: health.Status},
		logger.Field{Key: "checks", Value: len(checks)})
}

func iso(instant time.Time) string { return instant.UTC().Format("2006-01-02T15:04:05.000Z") }

func copyHealth(health monitoring.Health) monitoring.Health {
	health.Checks = maps.Clone(health.Checks)
	return health
}
