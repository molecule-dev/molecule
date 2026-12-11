package scheduler_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/scheduler/inprocess"
	"github.com/molecule-dev/molecule/go/core/scheduler"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestSchedulerRegistryAndTaskLifecycle(t *testing.T) {
	var registry, unrelated bond.Registry
	if _, err := scheduler.GetProvider(&registry); !errors.Is(err, scheduler.ErrUnbonded) {
		t.Fatalf("missing scheduler did not return a configuration error: %v", err)
	}
	if _, found := scheduler.GetOptionalProvider(nil); found {
		t.Fatal("missing optional scheduler was reported present")
	}
	provider, err := inprocess.New(inprocess.Config{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(provider.Stop)
	if err := scheduler.SetProvider(&registry, provider); err != nil || !scheduler.HasProvider(&registry) || scheduler.HasProvider(&unrelated) {
		t.Fatalf("scheduler did not stay scoped to its app registry: %v", err)
	}
	task := scheduler.Task{Name: "go-core-scheduler", Disabled: true, Interval: time.Hour, Run: func(context.Context) error { return nil }}
	if err := scheduler.Schedule(&registry, task); err != nil {
		t.Fatal(err)
	}
	if status, found, err := scheduler.GetStatus(&registry, task.Name); err != nil || !found || status.Enabled || status.NextRunAt != nil {
		t.Fatalf("disabled scheduler task returned an unexpected status: %v", err)
	}
	if err := scheduler.Start(&registry); err != nil {
		t.Fatal(err)
	}
	task.Disabled = false
	if err := scheduler.Schedule(&registry, task); err != nil {
		t.Fatal(err)
	}
	if rows, err := scheduler.GetAllStatuses(&registry); err != nil || len(rows) != 1 || !rows[0].Enabled || rows[0].NextRunAt == nil {
		t.Fatalf("replacing a disabled task did not arm its next run: %v", err)
	}
	if err := scheduler.Stop(&registry); err != nil {
		t.Fatal(err)
	}
	if status, found, err := scheduler.GetStatus(&registry, task.Name); err != nil || !found || status.NextRunAt != nil {
		t.Fatalf("stopped task still had an armed next run: %v", err)
	}
	if removed, err := scheduler.Unschedule(&registry, task.Name); err != nil || !removed {
		t.Fatalf("scheduler did not remove the task: %v", err)
	}
	if _, found, err := scheduler.GetStatus(&registry, task.Name); err != nil || found {
		t.Fatalf("removed scheduler task still appeared in the registry: %v", err)
	}
}
