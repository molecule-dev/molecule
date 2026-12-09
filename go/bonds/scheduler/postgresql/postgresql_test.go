package postgresql

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestPostgreSQLSchedulerRunLock(t *testing.T) {
	url := dbtest.PostgreSQLURL(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	a, err := NewLock(Config{URL: url, Heartbeat: 20 * time.Millisecond, MaxSessions: 1})
	if err != nil {
		t.Fatal(err)
	}
	b, err := NewLock(Config{URL: url, Heartbeat: 20 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = a.Close(ctx); _ = b.Close(ctx) }()
	var runs atomic.Int32
	run := func(context.Context) error { runs.Add(1); return nil }
	result := make(chan error, 1)
	started := make(chan struct{})
	continueRun := make(chan struct{})
	go func() {
		ran, err := a.RunExclusive(ctx, "go-window", 350*time.Millisecond, func(ctx context.Context) error {
			close(started)
			select {
			case <-continueRun:
				return run(ctx)
			case <-ctx.Done():
				return ctx.Err()
			}
		})
		if err == nil && !ran {
			err = errors.New("fixture owner did not win the run lock")
		}
		result <- err
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("first peer did not acquire the run lock")
	}
	if ran, err := a.RunExclusive(ctx, "go-capacity", 0, run); err != nil || ran {
		t.Fatal("maximum lock session count was ignored")
	}
	if ran, err := b.RunExclusive(ctx, "go-window", 0, run); err != nil || ran {
		t.Fatal("competing process ran while the other held the task lock")
	}
	close(continueRun)
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("first peer did not finish")
	}
	if ran, err := b.RunExclusive(ctx, "go-window", 0, run); err != nil || ran {
		t.Fatal("task ran twice during the same window")
	}
	for ctx.Err() == nil {
		ran, err := b.RunExclusive(ctx, "go-window", 0, run)
		if err != nil {
			t.Fatal(err)
		}
		if ran {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if runs.Load() != 2 {
		t.Fatal("task did not become available after the hold expired")
	}
	expected := errors.New("go-fixture handler failed")
	if ran, err := a.RunExclusive(ctx, "go-error", time.Hour, func(context.Context) error { return expected }); !ran || !errors.Is(err, expected) {
		t.Fatal("handler error did not propagate through the lock")
	}
	if ran, err := b.RunExclusive(ctx, "go-error", 0, run); err != nil || !ran {
		t.Fatal("failed run retained its hold window")
	}
	if ran, err := a.RunExclusive(ctx, "go-cleanup", time.Hour, run); err != nil || !ran || a.Close(ctx) != nil {
		t.Fatal("cleanup fixture could not hold and release advisory lock")
	}
	if ran, err := b.RunExclusive(ctx, "go-cleanup", 0, run); err != nil || !ran {
		t.Fatal("closing lock provider left its dedicated session active")
	}
}

func TestPostgreSQLSchedulerLockFailurePolicyAndKey(t *testing.T) {
	if AdvisoryKeyForTask("go-digest") != 97664385 || AdvisoryKeyForTask("go-schedule-🧪") != 1183727687 {
		t.Fatal("advisory lock key drifted from the TypeScript UTF-16 formula")
	}
	for _, allow := range []bool{false, true} {
		lock, err := NewLock(Config{RunUncoordinatedOnLockError: allow, Connect: func(context.Context) (*pgx.Conn, error) {
			return nil, errors.New("go-fixture database unavailable")
		}})
		if err != nil {
			t.Fatal(err)
		}
		called := false
		ran, err := lock.RunExclusive(t.Context(), "go-unavailable", 0, func(context.Context) error {
			called = true
			return nil
		})
		if err != nil || ran != allow || called != allow {
			t.Fatal("uncoordinated execution did not follow its explicit setting")
		}
		if lock.Close(t.Context()) != nil {
			t.Fatal("lock provider failed to close")
		}
	}
}

func TestPostgreSQLSchedulerAmbientCredentialsAndOrderlyHandoff(t *testing.T) {
	url := dbtest.PostgreSQLURL(t)
	t.Setenv("DATABASE_URL", url)
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
	defer cancel()
	for iteration := range 10 {
		first, err := NewLock(Config{Heartbeat: time.Millisecond})
		if err != nil {
			t.Fatalf("configured scheduler could not use its ambient connection binding: %v", err)
		}
		second, err := NewLock(Config{URL: url, Heartbeat: time.Millisecond})
		if err != nil {
			t.Fatal(err)
		}
		name := fmt.Sprintf("go-handoff-%d", iteration)
		run := func(context.Context) error { return nil }
		if ran, err := first.RunExclusive(ctx, name, time.Hour, run); err != nil || !ran {
			t.Fatalf("scheduler could not hold the live advisory lock: %v", err)
		}
		if err := first.Close(ctx); err != nil {
			t.Fatal(err)
		}
		if ran, err := second.RunExclusive(ctx, name, 0, run); err != nil || !ran {
			t.Fatalf("immediate scheduler handoff did not acquire the live lock: %v", err)
		}
		if err := second.Close(ctx); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPostgreSQLSchedulerConfigurationRedactsConnection(t *testing.T) {
	const marker = "go-fake-scheduler-password"
	config := Config{URL: "postgres://go-user:" + marker + "@localhost/go-scheduler", Heartbeat: time.Second}
	lock, err := NewLock(config)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), marker) || strings.Contains(fmt.Sprintf("%+v %#v %+v %#v", config, config, lock, lock), marker) {
		t.Fatal("scheduler configuration exposed the connection credential")
	}
}
