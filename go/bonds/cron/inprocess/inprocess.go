// Package inprocess runs five- and six-field cron schedules inside a Go process.
package inprocess

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"
	_ "time/tzdata"

	robcron "github.com/robfig/cron/v3"

	"github.com/molecule-dev/molecule/go/core/cron"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type Config struct {
	Timezone string
	Logger   logger.Logger
}

type Provider struct {
	zone   string
	log    logger.Logger
	mu     sync.Mutex
	jobs   map[string]*entry
	order  []string
	runs   sync.WaitGroup
	closed bool
	done   chan struct{}
}

type entry struct {
	job        cron.Job
	handler    func(context.Context) error
	options    cron.Options
	schedule   robcron.Schedule
	ctx        context.Context
	cancel     context.CancelFunc
	timer      *time.Timer
	generation uint64
	running    int
}

var _ cron.Provider = (*Provider)(nil)

var parser = robcron.NewParser(robcron.SecondOptional | robcron.Minute | robcron.Hour |
	robcron.Dom | robcron.Month | robcron.Dow)

func New(config Config) (*Provider, error) {
	if config.Timezone == "" {
		config.Timezone = "Local"
	}
	if _, err := time.LoadLocation(config.Timezone); err != nil {
		return nil, errors.New("cron: invalid default timezone")
	}
	if config.Logger == nil {
		config.Logger = logger.NewBondProxy(nil, nil)
	}
	return &Provider{zone: config.Timezone, log: config.Logger, jobs: make(map[string]*entry), done: make(chan struct{})}, nil
}

func (p *Provider) Schedule(ctx context.Context, name, expression string, handler func(context.Context) error, options cron.Options) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if strings.TrimSpace(name) == "" || handler == nil || options.MaxRuns < 0 ||
		!options.End.IsZero() && options.End.Before(options.Start) {
		return "", errors.New("cron: invalid job configuration")
	}
	zone := options.Timezone
	if zone == "" {
		zone = p.zone
	}
	calendar, err := parseCalendar(expression, zone)
	if err != nil {
		return "", fmt.Errorf("invalid cron expression for job %q: %w", name, err)
	}
	life, cancel := context.WithCancel(context.Background())
	job := &entry{job: cron.Job{ID: uuid.New(), Name: name, Expression: expression, Status: cron.Active},
		handler: handler, options: options, schedule: calendar, ctx: life, cancel: cancel}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		cancel()
		return "", cron.ErrClosed
	}
	p.jobs[job.job.ID] = job
	p.order = append(p.order, job.job.ID)
	now := time.Now()
	runInitial := options.RunOnInit && eligible(job, now)
	if runInitial {
		p.startRun(job, now)
	}
	p.arm(job, now)
	p.mu.Unlock()
	if runInitial {
		p.runAutomatic(ctx, job)
	}
	return job.job.ID, nil
}

func (p *Provider) Cancel(id string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	job, err := p.lookup(id)
	if err != nil {
		return err
	}
	stopTimer(job)
	job.cancel()
	delete(p.jobs, id)
	p.order = slices.DeleteFunc(p.order, func(item string) bool { return item == id })
	return nil
}

func (p *Provider) List() []cron.Job {
	p.mu.Lock()
	defer p.mu.Unlock()
	result := make([]cron.Job, 0, len(p.order))
	for _, id := range p.order {
		result = append(result, p.jobs[id].job)
	}
	return result
}

func (p *Provider) Pause(id string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	job, err := p.lookup(id)
	if err != nil {
		return err
	}
	if job.job.Status == cron.Active {
		job.job.Status = cron.Paused
		stopTimer(job)
	}
	return nil
}

func (p *Provider) Resume(id string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	job, err := p.lookup(id)
	if err != nil {
		return err
	}
	if job.job.Status == cron.Paused {
		job.job.Status = cron.Active
		p.arm(job, time.Now())
	}
	return nil
}

func (p *Provider) RunNow(ctx context.Context, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	job, err := p.lookup(id)
	if err != nil {
		p.mu.Unlock()
		return err
	}
	if exhausted(job) {
		p.mu.Unlock()
		return cron.ErrComplete
	}
	if job.options.NoOverlap && job.running > 0 {
		p.mu.Unlock()
		return cron.ErrBusy
	}
	p.startRun(job, time.Now())
	p.mu.Unlock()
	return p.invoke(ctx, job)
}

func (p *Provider) Close(ctx context.Context) error {
	p.mu.Lock()
	if !p.closed {
		p.closed = true
		for _, job := range p.jobs {
			stopTimer(job)
			job.cancel()
		}
		clear(p.jobs)
		p.order = nil
		go func() { p.runs.Wait(); close(p.done) }()
	}
	p.mu.Unlock()
	select {
	case <-p.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (p *Provider) lookup(id string) (*entry, error) {
	if p.closed {
		return nil, cron.ErrClosed
	}
	if job := p.jobs[id]; job != nil {
		return job, nil
	}
	return nil, cron.ErrNotFound
}

func (p *Provider) arm(job *entry, from time.Time) {
	if job.job.Status != cron.Active {
		return
	}
	if from.Before(job.options.Start) {
		from = job.options.Start.Add(-time.Nanosecond)
	}
	next := job.schedule.Next(from)
	if next.IsZero() || !job.options.End.IsZero() && next.After(job.options.End) {
		job.job.Status = cron.Completed
		stopTimer(job)
		return
	}
	job.job.NextRun = next.UTC()
	job.generation++
	generation := job.generation
	job.timer = time.AfterFunc(time.Until(next), func() { p.scheduled(job, generation) })
}

func stopTimer(job *entry) {
	job.generation++
	if job.timer != nil {
		job.timer.Stop()
		job.timer = nil
	}
	job.job.NextRun = time.Time{}
}

func (p *Provider) scheduled(job *entry, generation uint64) {
	p.mu.Lock()
	if p.closed || job.ctx.Err() != nil || job.job.Status != cron.Active || generation != job.generation {
		p.mu.Unlock()
		return
	}
	now := time.Now()
	if !eligible(job, now) {
		p.arm(job, now)
		p.mu.Unlock()
		return
	}
	if job.options.NoOverlap && job.running > 0 {
		p.arm(job, now)
		p.mu.Unlock()
		p.log.Log(job.ctx, logger.Warn, "cron job skipped an overlapping execution", logger.Field{Key: "jobId", Value: job.job.ID})
		return
	}
	p.startRun(job, now)
	p.arm(job, now)
	p.mu.Unlock()
	p.runAutomatic(job.ctx, job)
}

func (p *Provider) runAutomatic(ctx context.Context, job *entry) {
	if err := p.invoke(ctx, job); err != nil && job.ctx.Err() == nil && ctx.Err() == nil {
		p.log.Log(job.ctx, logger.Error, "cron job handler failed", logger.Field{Key: "jobId", Value: job.job.ID})
	}
}

func eligible(job *entry, now time.Time) bool {
	return !now.Before(job.options.Start) && (job.options.End.IsZero() || !now.After(job.options.End))
}

func exhausted(job *entry) bool {
	return job.options.MaxRuns > 0 && job.job.RunCount >= job.options.MaxRuns
}

func (p *Provider) startRun(job *entry, now time.Time) {
	job.running++
	job.job.LastRun = now.UTC()
	job.job.RunCount++
	p.runs.Add(1)
	if exhausted(job) {
		job.job.Status = cron.Completed
		stopTimer(job)
	}
}

func (p *Provider) invoke(ctx context.Context, job *entry) (err error) {
	defer p.runs.Done()
	defer func() {
		p.mu.Lock()
		job.running--
		p.mu.Unlock()
		if recover() != nil {
			err = errors.New("cron: handler panicked")
		}
	}()
	combined, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(job.ctx, cancel)
	defer stop()
	if job.ctx.Err() != nil {
		return job.ctx.Err()
	}
	return job.handler(combined)
}
