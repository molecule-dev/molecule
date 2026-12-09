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

	"github.com/molecule-dev/molecule/go/core/instanceleadership"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

type fixturePeer struct {
	election *instanceleadership.Election
	pid      atomic.Uint32
	starts   atomic.Int32
	stops    atomic.Int32
}

func TestPostgreSQLLeadershipFailover(t *testing.T) {
	url := dbtest.PostgreSQLURL(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	control, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal("fixture PostgreSQL connection failed")
	}
	defer control.Close(t.Context())
	startPeer := func() *fixturePeer {
		t.Helper()
		peer := new(fixturePeer)
		election, err := New(Config{LockID: 8675310, Heartbeat: 35 * time.Millisecond, IdleTimeout: 250 * time.Millisecond,
			RetryInterval: 50 * time.Millisecond, QueryTimeout: time.Second,
			Connect: func(ctx context.Context) (*pgx.Conn, error) {
				conn, err := pgx.Connect(ctx, url)
				if err == nil {
					peer.pid.Store(conn.PgConn().PID())
				}
				return conn, err
			}})
		if err != nil {
			t.Fatal(err)
		}
		peer.election = election
		t.Cleanup(func() {
			shutdown, done := context.WithTimeout(context.Background(), 2*time.Second)
			defer done()
			_ = election.Release(shutdown)
		})
		if err := election.Acquire(ctx, instanceleadership.Hooks{
			OnAcquired: func(context.Context) error { peer.starts.Add(1); return nil },
			OnLost:     func(context.Context) error { peer.stops.Add(1); return nil },
		}); err != nil {
			t.Fatal(err)
		}
		return peer
	}
	wait := func(condition func() bool) {
		t.Helper()
		for !condition() && ctx.Err() == nil {
			time.Sleep(10 * time.Millisecond)
		}
		if ctx.Err() != nil {
			t.Fatal("PostgreSQL leadership did not reach the expected state")
		}
	}
	first := startPeer()
	wait(func() bool { return first.starts.Load() == 1 })
	second := startPeer()
	wait(func() bool { return second.pid.Load() != 0 })
	time.Sleep(80 * time.Millisecond)
	if first.election.State() != instanceleadership.Leader || second.starts.Load() != 0 {
		t.Fatal("two peers ran singleton work under one advisory lock")
	}

	// Terminate only the uniquely identified Go fixture session. Releasing
	// a production connection or any external database is outside this test.
	var terminated bool
	if err := control.QueryRow(ctx, "SELECT pg_terminate_backend($1)", int32(first.pid.Load())).Scan(&terminated); err != nil || !terminated {
		t.Fatal("could not end the isolated leadership fixture session")
	}
	wait(func() bool {
		return first.stops.Load() == 1 &&
			(second.starts.Load() == 1 || first.starts.Load() == 2)
	})
	if first.election.IsLeader() && second.election.IsLeader() {
		t.Fatal("failover reported two leaders after the previous instance observed its lost session")
	}

	// Gracefully release whichever peer retained the lock and prove takeover.
	leader, follower := first, second
	if second.election.IsLeader() {
		leader, follower = second, first
	}
	before := follower.starts.Load()
	if err := leader.election.Release(ctx); err != nil {
		t.Fatal(err)
	}
	wait(func() bool { return follower.starts.Load() > before })
	if !follower.election.IsLeader() || leader.election.State() != instanceleadership.Stopped {
		t.Fatal("the remaining peer did not acquire the released resource")
	}
}

func TestPostgreSQLLeadershipConfiguration(t *testing.T) {
	for _, cfg := range []Config{
		{},
		{URL: "go-invalid", LockID: 1},
		{URL: "postgresql://localhost/go-test", LockID: 1, IdleTimeout: time.Millisecond},
		{URL: "postgresql://localhost/go-test", LockID: 1, Connect: func(context.Context) (*pgx.Conn, error) { return nil, nil }},
	} {
		if _, err := New(cfg); err == nil {
			t.Fatal("an unsafe leadership configuration was accepted")
		}
	}
	const url = "postgresql://go-user:go-fake-password@localhost/go-leadership"
	config := Config{URL: url, LockID: 1}
	data, err := json.Marshal(config)
	if err != nil || strings.Contains(string(data), "go-fake-password") || strings.Contains(fmt.Sprintf("%+v %#v", config, config), "go-fake-password") {
		t.Fatal("leadership configuration exposed a connection credential")
	}
}

func TestPostgreSQLLeadershipDedicatedFactoryLive(t *testing.T) {
	url := dbtest.PostgreSQLURL(t)
	t.Setenv("DATABASE_URL", url)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	const lockID = 8675310
	factory, err := Factory(Config{LockID: lockID})
	if err != nil {
		t.Fatal("factory did not resolve the isolated database binding")
	}
	first, err := factory(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close(t.Context())
	second, err := factory(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close(t.Context())
	for range 2 {
		if locked, err := first.TryLock(ctx); err != nil || !locked {
			t.Fatalf("dedicated session did not retain the acquired lock: %v", err)
		}
	}
	if locked, err := second.TryLock(ctx); err != nil || locked {
		t.Fatalf("competing session acquired a held lock: %v", err)
	}
	if err := first.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if err := first.Close(ctx); err != nil {
		t.Fatal("dedicated session could not be closed twice")
	}
	if err := first.Check(ctx); !errors.Is(err, errClosed) {
		t.Fatalf("closed session heartbeat returned %v", err)
	}
	if locked, err := second.TryLock(ctx); err != nil || !locked {
		t.Fatalf("closing the first session did not release its advisory lock: %v", err)
	}
	var abandoned *pgx.Conn
	badFactory, err := Factory(Config{LockID: lockID, Connect: func(ctx context.Context) (*pgx.Conn, error) {
		conn, err := pgx.Connect(ctx, url)
		if err != nil {
			return nil, err
		}
		abandoned = conn
		return conn, errors.New("go-synthetic-connection-setup-failure")
	}})
	if err != nil {
		t.Fatal(err)
	}
	if result, err := badFactory(ctx); err == nil || result != nil || abandoned == nil || !abandoned.IsClosed() {
		t.Fatal("a partially initialized connection was left open")
	}
}
