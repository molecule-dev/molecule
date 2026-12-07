// Package inprocess provides an interval scheduler with non-overlapping tasks.
package inprocess

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/scheduler"
)

type Config struct {
	// Stagger defaults to two seconds when nil. Set an explicit zero for immediate startup.
	Stagger *time.Duration
	Lock    scheduler.RunLock
}

type Provider struct {
	mu      sync.Mutex
	stagger time.Duration
	lock    scheduler.RunLock
	started bool
	index   int
	tasks   map[string]*entry
	order   []string
	running map[string]bool
}

type entry struct {
	task   scheduler.Task
	status scheduler.Status
	ctx    context.Context
	cancel context.CancelFunc
	timer  *time.Timer
}

var _ scheduler.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	stagger := 2 * time.Second
	if config.Stagger != nil {
		stagger = *config.Stagger
	}
	if stagger < 0 {
		return nil, errors.New("scheduler: stagger may not be negative")
	}
	return &Provider{stagger: stagger, lock: config.Lock, tasks: make(map[string]*entry), running: make(map[string]bool)}, nil
}

func (p *Provider) Schedule(task scheduler.Task) error {
	if strings.TrimSpace(task.Name) == "" || task.Interval < time.Millisecond || task.Run == nil {
		return errors.New("scheduler: task requires a name, handler and positive interval")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if previous := p.tasks[task.Name]; previous != nil {
		stop(previous)
	} else {
		p.order = append(p.order, task.Name)
	}
	current := entry{task: task, status: scheduler.Status{Name: task.Name, Enabled: !task.Disabled}}
	p.tasks[task.Name] = &current
	if p.started && !task.Disabled {
		p.arm(&current, p.nextStagger(p.enabledCount()))
	}
	return nil
}

func (p *Provider) Unschedule(name string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	entry := p.tasks[name]
	if entry == nil {
		return false
	}
	stop(entry)
	delete(p.tasks, name)
	p.order = slices.DeleteFunc(p.order, func(item string) bool { return item == name })
	return true
}

func (p *Provider) Status(name string) (scheduler.Status, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if entry := p.tasks[name]; entry != nil {
		return copyStatus(entry.status), true
	}
	return scheduler.Status{}, false
}

func (p *Provider) Statuses() []scheduler.Status {
	p.mu.Lock()
	defer p.mu.Unlock()
	result := make([]scheduler.Status, 0, len(p.order))
	for _, name := range p.order {
		result = append(result, copyStatus(p.tasks[name].status))
	}
	return result
}

func (p *Provider) Start() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.started {
		return
	}
	p.started = true
	p.index = 0
	enabled := p.enabledCount()
	for _, name := range p.order {
		entry := p.tasks[name]
		if !entry.task.Disabled {
			p.arm(entry, p.nextStagger(enabled))
		}
	}
}

// Stop cancels current task contexts and timers. It is safe to call from a
// task handler. A subsequent Start keeps the stored task status.
func (p *Provider) Stop() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.started = false
	for _, entry := range p.tasks {
		stop(entry)
	}
}

func (p *Provider) enabledCount() int {
	count := 0
	for _, entry := range p.tasks {
		if !entry.task.Disabled {
			count++
		}
	}
	return max(count, 1)
}

func (p *Provider) nextStagger(enabled int) time.Duration {
	p.index %= enabled
	delay := time.Duration(p.index) * p.stagger
	p.index++
	return max(0, delay)
}

func (p *Provider) arm(entry *entry, delay time.Duration) {
	ctx, cancel := context.WithCancel(context.Background())
	entry.ctx, entry.cancel = ctx, cancel
	p.scheduleTick(entry, ctx, delay)
}

func (p *Provider) scheduleTick(entry *entry, ctx context.Context, delay time.Duration) {
	next := time.Now().UTC().Add(delay)
	entry.status.NextRunAt = &next
	entry.timer = time.AfterFunc(delay, func() { p.tick(ctx, entry) })
}

func stop(entry *entry) {
	if entry.timer != nil {
		entry.timer.Stop()
		entry.timer = nil
	}
	if entry.cancel != nil {
		entry.cancel()
		entry.cancel = nil
	}
	entry.status.NextRunAt = nil
}

func (p *Provider) tick(ctx context.Context, entry *entry) {
	p.mu.Lock()
	if ctx.Err() != nil {
		p.mu.Unlock()
		return
	}
	name := entry.task.Name
	p.scheduleTick(entry, ctx, entry.task.Interval)
	if p.running[name] {
		p.mu.Unlock()
		return
	}
	p.running[name] = true
	entry.status.IsRunning = true
	p.mu.Unlock()

	started := time.Now()
	ran, err := p.execute(ctx, entry.task)
	finished := time.Now().UTC()
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.running, name)
	entry.status.IsRunning = false
	if !ran {
		return
	}
	entry.status.TotalRuns++
	entry.status.LastRunAt = &finished
	duration := time.Since(started).Milliseconds()
	entry.status.DurationMS = &duration
	if err != nil {
		message := err.Error()
		entry.status.LastError = &message
		entry.status.TotalFailures++
		return
	}
	entry.status.LastError = nil
	entry.status.LastSuccessAt = &finished
}

func (p *Provider) execute(ctx context.Context, task scheduler.Task) (ran bool, err error) {
	run := func(ctx context.Context) (err error) {
		defer func() {
			if recover() != nil {
				err = errors.New("scheduler: task panicked")
			}
		}()
		if err := ctx.Err(); err != nil {
			return err
		}
		return task.Run(ctx)
	}
	if p.lock == nil {
		return true, run(ctx)
	}
	margin := min(250*time.Millisecond, max(time.Millisecond, task.Interval/10))
	return p.lock.RunExclusive(ctx, task.Name, max(0, task.Interval-margin), run)
}

func copyStatus(status scheduler.Status) scheduler.Status {
	status.LastRunAt = copyPointer(status.LastRunAt)
	status.NextRunAt = copyPointer(status.NextRunAt)
	status.LastError = copyPointer(status.LastError)
	status.DurationMS = copyPointer(status.DurationMS)
	status.LastSuccessAt = copyPointer(status.LastSuccessAt)
	return status
}

func copyPointer[T any](pointer *T) *T {
	if pointer == nil {
		return nil
	}
	copy := *pointer
	return &copy
}
