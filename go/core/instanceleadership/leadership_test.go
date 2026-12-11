package instanceleadership

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type lockSession struct {
	checks atomic.Int32
	closed atomic.Bool
}

func (s *lockSession) TryLock(context.Context) (bool, error) { return true, nil }
func (s *lockSession) Check(context.Context) error {
	s.checks.Add(1)
	return nil
}
func (s *lockSession) Close(context.Context) error { s.closed.Store(true); return nil }

func TestElectionHeartbeatAndShutdown(t *testing.T) {
	session := new(lockSession)
	var opens, starts, stops atomic.Int32
	election, err := New(Config{Open: func(context.Context) (Session, error) {
		opens.Add(1)
		return session, nil
	}, Heartbeat: 5 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	var registry, unrelated bond.Registry
	if _, err := LeadershipState(&registry); !errors.Is(err, ErrUnbonded) {
		t.Fatalf("unconfigured leadership lookup returned the wrong error: %v", err)
	}
	if err := SetProvider(&registry, election); err != nil || !HasProvider(&registry) || HasProvider(&unrelated) {
		t.Fatalf("leadership provider was not isolated to its application: %v", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	started := make(chan struct{})
	hooks := Hooks{OnAcquired: func(tenure context.Context) error {
		starts.Add(1)
		close(started)
		<-tenure.Done()
		return tenure.Err()
	}, OnLost: func(context.Context) error {
		if session.closed.Load() {
			t.Error("session closed before the leader had finished cleanup")
		}
		stops.Add(1)
		return nil
	}}
	if state, err := LeadershipState(&registry); err != nil || state != Follower {
		t.Fatalf("new leadership provider did not begin as a follower: %v", err)
	}
	if AcquireLeadership(ctx, &registry, hooks) != nil || AcquireLeadership(ctx, &registry, hooks) != nil {
		t.Fatal("election did not start as a single follower")
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("singleton work did not start")
	}
	for session.checks.Load() < 2 && ctx.Err() == nil {
		time.Sleep(5 * time.Millisecond)
	}
	if leader, err := IsLeader(&registry); err != nil || !leader || session.checks.Load() < 2 {
		t.Fatal("leadership heartbeat stalled during application startup")
	}
	if err := ReleaseLeadership(ctx, &registry); err != nil || election.State() != Stopped || !session.closed.Load() ||
		opens.Load() != 1 || starts.Load() != 1 || stops.Load() != 1 {
		t.Fatal("release did not cancel once, run cleanup, and close the dedicated session")
	}
}

func TestElectionStopsAfterFailedCleanup(t *testing.T) {
	var opens atomic.Int32
	first := new(lockSession)
	election, err := New(Config{RetryInterval: 50 * time.Millisecond, Open: func(context.Context) (Session, error) {
		opens.Add(1)
		return first, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	cleanupError := errors.New("go-fixture cleanup error")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := election.Acquire(ctx, Hooks{OnAcquired: func(context.Context) error {
		return errors.New("go-fixture startup error")
	}, OnLost: func(context.Context) error { return cleanupError }}); err != nil {
		t.Fatal(err)
	}
	for election.State() != Stopped && ctx.Err() == nil {
		time.Sleep(5 * time.Millisecond)
	}
	if !errors.Is(election.Release(ctx), cleanupError) || !first.closed.Load() || opens.Load() != 1 {
		t.Fatal("election retried after failing to stop prior singleton work")
	}
}
