package cron_test

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/cron/inprocess"
	"github.com/molecule-dev/molecule/go/core/cron"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type schedulerWithoutResources struct{ cron.Scheduler }

func TestCronProviderContract(t *testing.T) {
	var registry, unrelated bond.Registry
	if _, err := cron.List(&registry); !errors.Is(err, cron.ErrUnbonded) {
		t.Fatalf("unconfigured scheduler returned the wrong error: %v", err)
	}
	provider, err := inprocess.New(inprocess.Config{Timezone: "UTC"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { provider.Close(context.Background()) })
	if err := cron.SetProvider(&registry, schedulerWithoutResources{provider}); err != nil || !cron.HasProvider(&registry) || cron.HasProvider(&unrelated) {
		t.Fatalf("scheduler registration was not application-scoped: %v", err)
	}
	if err := cron.Close(t.Context(), &registry); err != nil {
		t.Fatalf("scheduler without close capability failed teardown: %v", err)
	}
	var calls atomic.Int32
	const expression = "0 0 1 1 *"
	id, err := cron.Schedule(t.Context(), &registry, "go-cron-provider", expression, func(context.Context) error {
		calls.Add(1)
		return nil
	}, cron.Options{RunOnInit: true, MaxRuns: 2})
	if err != nil || id == "" || calls.Load() != 1 {
		t.Fatalf("scheduler did not receive its name, handler and options: %v", err)
	}
	check := func(status cron.Status) {
		t.Helper()
		rows, err := cron.List(&registry)
		if err != nil || len(rows) != 1 || rows[0].ID != id || rows[0].Expression != expression || rows[0].Status != status {
			t.Fatalf("scheduler did not report the requested state %s: %v", status, err)
		}
	}
	if err := cron.Pause(&registry, id); err != nil {
		t.Fatal(err)
	}
	check(cron.Paused)
	if err := cron.Resume(&registry, id); err != nil {
		t.Fatal(err)
	}
	check(cron.Active)
	if err := cron.RunNow(t.Context(), &registry, id); err != nil || calls.Load() != 2 {
		t.Fatalf("manual scheduler execution did not complete: %v", err)
	}
	check(cron.Completed)
	if err := cron.Cancel(&registry, id); err != nil {
		t.Fatal(err)
	}
	if err := cron.Cancel(&registry, id); !errors.Is(err, cron.ErrNotFound) {
		t.Fatalf("scheduler did not preserve the missing job error: %v", err)
	}
	if err := cron.SetProvider(&registry, provider); err != nil {
		t.Fatal(err)
	}
	if err := cron.Close(t.Context(), &registry); err != nil {
		t.Fatalf("scheduler did not close through the registry: %v", err)
	}
}
