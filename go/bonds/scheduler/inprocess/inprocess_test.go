package inprocess

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/scheduler"
)

func TestSchedulerCancellationReplacementAndStatus(t *testing.T) {
	stagger := 150 * time.Millisecond
	p, err := New(Config{Stagger: &stagger})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Stop()
	var anchor, old, updated, disabled atomic.Int32
	first := scheduler.Task{Name: "go-anchor", Interval: 20 * time.Millisecond, Run: func(context.Context) error {
		anchor.Add(1)
		return nil
	}}
	target := scheduler.Task{Name: "go-replace", Interval: 20 * time.Millisecond, Run: func(context.Context) error {
		old.Add(1)
		return nil
	}}
	off := scheduler.Task{Name: "go-disabled", Disabled: true, Interval: 20 * time.Millisecond, Run: func(context.Context) error {
		disabled.Add(1)
		return nil
	}}
	for _, task := range []scheduler.Task{first, target, off} {
		if err := p.Schedule(task); err != nil {
			t.Fatal(err)
		}
	}
	if status, found := p.Status(first.Name); !found || status.NextRunAt != nil || len(p.Statuses()) != 3 {
		t.Fatal("scheduler did not retain stopped tasks")
	}
	p.Start()
	p.Start()
	target.Run = func(context.Context) error {
		if updated.Add(1) == 1 {
			return errors.New("go-fixture first attempt")
		}
		return nil
	}
	if err := p.Schedule(target); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for ctx.Err() == nil {
		status, _ := p.Status(target.Name)
		if status.TotalRuns >= 2 && status.TotalFailures == 1 && status.LastSuccessAt != nil {
			if status.LastError != nil || status.DurationMS == nil || status.LastRunAt == nil || !status.Enabled {
				t.Fatal("scheduler did not report completed task status")
			}
			*status.LastRunAt = time.Time{}
			stored, _ := p.Status(target.Name)
			if stored.LastRunAt.IsZero() {
				t.Fatal("changing the returned status changed scheduler state")
			}
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(stagger)
	if ctx.Err() != nil || old.Load() != 0 || disabled.Load() != 0 || anchor.Load() < 2 {
		t.Fatal("an obsolete or disabled timer fired, or the active timers did not run")
	}
	if !p.Unschedule(target.Name) || p.Unschedule(target.Name) {
		t.Fatal("unschedule did not report removal exactly once")
	}
	p.Stop()
	if current, _ := p.Status(first.Name); current.NextRunAt != nil {
		t.Fatal("stopped job continued to report an armed timer")
	}
	before := anchor.Load()
	p.Start()
	for anchor.Load() == before && ctx.Err() == nil {
		time.Sleep(10 * time.Millisecond)
	}
	if ctx.Err() != nil {
		t.Fatal("stopped scheduler could not restart")
	}
}

func TestSchedulerSlowTaskDoesNotOverlap(t *testing.T) {
	zero := time.Duration(0)
	p, err := New(Config{Stagger: &zero})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Stop()
	started := make(chan struct{})
	canceled := make(chan struct{})
	var seen atomic.Int32
	if err := p.Schedule(scheduler.Task{Name: "go-slow", Interval: 10 * time.Millisecond, Run: func(ctx context.Context) error {
		if seen.Add(1) == 1 {
			close(started)
		}
		<-ctx.Done()
		close(canceled)
		return nil
	}}); err != nil {
		t.Fatal(err)
	}
	p.Start()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("slow task never started")
	}
	select {
	case <-canceled:
		t.Fatal("task canceled before scheduler shutdown")
	case <-time.After(50 * time.Millisecond):
	}
	if seen.Load() != 1 || !p.Unschedule("go-slow") {
		t.Fatal("slow task overlapped or could not be removed")
	}
	select {
	case <-canceled:
	case <-time.After(5 * time.Second):
		t.Fatal("removing a task did not cancel its execution context")
	}
}
