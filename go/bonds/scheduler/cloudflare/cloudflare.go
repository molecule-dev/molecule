// Package cloudflare runs scheduler tasks when a platform Cron Trigger is delivered.
package cloudflare

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/scheduler"
)

var ErrTask = errors.New("cloudflare scheduler: invalid task")
var errPanic = errors.New("scheduled task panicked")

type Config struct {
	RespectIntervalWithinIsolate bool
	Now                          func() time.Time
}

type Provider struct {
	config  Config
	mu      sync.Mutex
	started bool
	order   []string
	tasks   map[string]*entry
	active  map[string]bool
}

type entry struct {
	task        scheduler.Task
	lastRun     time.Time
	lastSuccess time.Time
	duration    int64
	runs        int64
	failures    int64
	lastError   string
}

var _ scheduler.Provider = (*Provider)(nil)

func New(config Config) *Provider {
	if config.Now == nil {
		config.Now = time.Now
	}
	return &Provider{config: config, tasks: make(map[string]*entry), active: make(map[string]bool)}
}

func (p *Provider) Schedule(task scheduler.Task) error {
	if strings.TrimSpace(task.Name) == "" || task.Run == nil || task.Interval <= 0 {
		return ErrTask
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.tasks[task.Name] == nil {
		p.order = append(p.order, task.Name)
	}
	p.tasks[task.Name] = &entry{task: task}
	return nil
}

func (p *Provider) Unschedule(name string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.tasks[name] == nil {
		return false
	}
	delete(p.tasks, name)
	p.order = slices.DeleteFunc(p.order, func(key string) bool { return key == name })
	return true
}

func (p *Provider) Start() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.started = true
}

func (p *Provider) Stop() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.started = false
}

func (p *Provider) Status(name string) (scheduler.Status, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	task := p.tasks[name]
	if task == nil {
		return scheduler.Status{}, false
	}
	return status(*task, p.active[name]), true
}

func (p *Provider) Statuses() []scheduler.Status {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.statusesLocked()
}

func (p *Provider) statusesLocked() []scheduler.Status {
	statuses := make([]scheduler.Status, 0, len(p.order))
	for _, name := range p.order {
		statuses = append(statuses, status(*p.tasks[name], p.active[name]))
	}
	return statuses
}

func status(task entry, running bool) scheduler.Status {
	report := scheduler.Status{
		Name: task.task.Name, Enabled: !task.task.Disabled, IsRunning: running,
		TotalRuns: task.runs, TotalFailures: task.failures,
	}
	if task.runs > 0 {
		report.LastRunAt = &task.lastRun
		report.DurationMS = &task.duration
	}
	if !task.lastSuccess.IsZero() {
		report.LastSuccessAt = &task.lastSuccess
	}
	if task.lastError != "" {
		report.LastError = &task.lastError
	}
	return report
}

// RunDueTasks is the entry point for one Cron Trigger delivery.
// One task failure is recorded in its status and the sweep continues.
func (p *Provider) RunDueTasks(ctx context.Context) []scheduler.Status {
	p.mu.Lock()
	if !p.started {
		p.mu.Unlock()
		return []scheduler.Status{}
	}
	tasks := make([]*entry, 0, len(p.order))
	for _, name := range p.order {
		tasks = append(tasks, p.tasks[name])
	}
	p.mu.Unlock()
	now := p.config.Now()
	for _, task := range tasks {
		if ctx.Err() != nil {
			break
		}
		if !p.begin(task, now) {
			continue
		}
		start := p.config.Now()
		err := call(ctx, task.task.Run)
		completed := p.config.Now().UTC()
		p.finish(task, start, completed, err)
	}
	return p.Statuses()
}

func (p *Provider) begin(task *entry, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	name := task.task.Name
	if !p.started || task.task.Disabled || p.active[name] || p.tasks[name] != task {
		return false
	}
	if p.config.RespectIntervalWithinIsolate && !task.lastRun.IsZero() && now.Sub(task.lastRun) < task.task.Interval {
		return false
	}
	p.active[name] = true
	return true
}

func (p *Provider) finish(task *entry, start, completed time.Time, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.active, task.task.Name)
	task.lastRun = completed
	task.duration = max(0, completed.Sub(start).Milliseconds())
	task.runs++
	task.lastError = ""
	if err != nil {
		task.lastError = err.Error()
		task.failures++
	} else {
		task.lastSuccess = completed
	}
}

func call(ctx context.Context, run func(context.Context) error) (err error) {
	defer func() {
		if recover() != nil {
			err = errPanic
		}
	}()
	return run(ctx)
}
