package cloudflare

import (
	"context"
	"errors"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/scheduler"
)

func TestCloudflareCronTriggerLifecycle(t *testing.T) {
	now := time.Date(2026, 12, 8, 4, 23, 0, 0, time.UTC)
	provider := New(Config{RespectIntervalWithinIsolate: true, Now: func() time.Time { return now }})
	var visits []string
	for _, name := range []string{"go-first", "go-broken", "go-last", "go-disabled"} {
		err := provider.Schedule(scheduler.Task{Name: name, Interval: time.Minute, Disabled: name == "go-disabled", Run: func(context.Context) error {
			visits = append(visits, name)
			now = now.Add(5 * time.Millisecond)
			if name == "go-broken" {
				return errors.New("go-fixture rejected")
			}
			return nil
		}})
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	if reports := provider.RunDueTasks(ctx); len(reports) != 0 || len(visits) != 0 {
		t.Fatal("stopped scheduler ran tasks")
	}
	provider.Start()
	report := provider.RunDueTasks(ctx)
	if !slices.Equal(visits, []string{"go-first", "go-broken", "go-last"}) || len(report) != 4 {
		t.Fatal("platform trigger did not run enabled tasks sequentially")
	}
	if report[1].TotalFailures != 1 || report[1].TotalRuns != 1 || report[1].LastError == nil || report[1].LastSuccessAt != nil ||
		report[2].LastSuccessAt == nil || report[2].LastRunAt == nil || report[2].DurationMS == nil || *report[2].DurationMS != 5 {
		t.Fatal("failure or successful status did not track the scheduled invocation")
	}
	for _, record := range report {
		if record.NextRunAt != nil || record.IsRunning {
			t.Fatal("platform-owned next run was guessed or task remained active")
		}
	}
	provider.RunDueTasks(ctx)
	if len(visits) != 3 {
		t.Fatal("isolated re-trigger did not respect the configured task intervals")
	}
	now = now.Add(time.Minute)
	provider.RunDueTasks(ctx)
	if len(visits) != 6 {
		t.Fatal("tasks did not run when their local interval elapsed")
	}
	provider.Stop()
	if !provider.Unschedule("go-disabled") || provider.Unschedule("go-disabled") || len(provider.Statuses()) != 3 {
		t.Fatal("removing a task did not update state")
	}
}

func TestCloudflareOverlappingDeliveriesAndReplacement(t *testing.T) {
	provider := New(Config{})
	provider.Start()
	entered, release, finished := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var replacementRuns atomic.Int64
	if err := provider.Schedule(scheduler.Task{Name: "go-exclusive", Interval: time.Second, Run: func(context.Context) error {
		close(entered)
		<-release
		panic("go fixture panic is recorded")
	}}); err != nil {
		t.Fatal(err)
	}
	go func() { defer close(finished); provider.RunDueTasks(t.Context()) }()
	<-entered
	replacement := scheduler.Task{Name: "go-exclusive", Interval: time.Second, Run: func(context.Context) error { replacementRuns.Add(1); return nil }}
	if err := provider.Schedule(replacement); err != nil {
		t.Fatal(err)
	}
	report := provider.RunDueTasks(t.Context())
	if len(report) != 1 || !report[0].IsRunning || replacementRuns.Load() != 0 {
		t.Fatal("overlapping delivery ran the replaced task concurrently")
	}
	close(release)
	<-finished
	report = provider.RunDueTasks(t.Context())
	if report[0].TotalRuns != 1 || report[0].TotalFailures != 0 || replacementRuns.Load() != 1 {
		t.Fatal("the previous entry contaminated its replacement after completion")
	}
}
