// Package postgresql coordinates Go scheduler instances with PostgreSQL locks.
package postgresql

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/jackc/pgx/v5"

	"github.com/molecule-dev/molecule/go/bonds/scheduler/inprocess"
	"github.com/molecule-dev/molecule/go/core/scheduler"
)

type Config struct {
	URL         string                                   `json:"-"`
	Connect     func(context.Context) (*pgx.Conn, error) `json:"-"`
	LockClassID int32
	Stagger     *time.Duration
	// MaxSessions bounds the dedicated lock connections created by this provider.
	MaxSessions int
	Timeout     time.Duration
	Heartbeat   time.Duration
	// RunUncoordinatedOnLockError explicitly permits work without a lock.
	RunUncoordinatedOnLockError bool
}

func (Config) String() string     { return "PostgreSQL scheduler configuration" }
func (c Config) GoString() string { return c.String() }

type Lock struct {
	config  Config
	connect func(context.Context) (*pgx.Conn, error)
	mu      sync.Mutex
	active  map[int32]context.CancelFunc
	closed  bool
	done    chan struct{}
}

func (*Lock) String() string     { return "PostgreSQL scheduler run lock" }
func (l *Lock) GoString() string { return l.String() }

var _ scheduler.RunLock = (*Lock)(nil)

func New(config Config) (*inprocess.Provider, error) {
	lock, err := NewLock(config)
	if err != nil {
		return nil, err
	}
	return inprocess.New(inprocess.Config{Stagger: config.Stagger, Lock: lock})
}

func NewLock(config Config) (*Lock, error) {
	if config.Connect == nil && config.URL == "" {
		config.URL = os.Getenv("DATABASE_URL")
	}
	if (config.Connect == nil) == (config.URL == "") || config.MaxSessions < 0 || config.Timeout < 0 || config.Heartbeat < 0 {
		return nil, errors.New("scheduler PostgreSQL: invalid connection configuration")
	}
	if config.LockClassID == 0 {
		config.LockClassID = 8675311
	}
	if config.MaxSessions == 0 {
		config.MaxSessions = 32
	}
	if config.Timeout == 0 {
		config.Timeout = 5 * time.Second
	}
	if config.Heartbeat == 0 {
		config.Heartbeat = 5 * time.Second
	}
	if config.Heartbeat >= 15*time.Second/2 {
		return nil, errors.New("scheduler PostgreSQL: heartbeat must be below half the idle session limit")
	}
	connect := config.Connect
	if connect == nil {
		settings, err := pgx.ParseConfig(config.URL)
		if err != nil {
			return nil, errors.New("scheduler PostgreSQL: invalid connection settings")
		}
		connect = func(ctx context.Context) (*pgx.Conn, error) { return pgx.ConnectConfig(ctx, settings.Copy()) }
	}
	config.URL, config.Connect = "", nil
	return &Lock{config: config, connect: connect, active: make(map[int32]context.CancelFunc), done: make(chan struct{})}, nil
}

// AdvisoryKeyForTask matches the existing TypeScript lock key for each UTF-16 name.
func AdvisoryKeyForTask(name string) int32 {
	var hash uint32 = 0x811c9dc5
	for _, code := range utf16.Encode([]rune(name)) {
		hash ^= uint32(code)
		hash *= 0x01000193
	}
	return int32(hash >> 1)
}

func (l *Lock) RunExclusive(ctx context.Context, name string, hold time.Duration, run func(context.Context) error) (bool, error) {
	if strings.TrimSpace(name) == "" || run == nil || hold < 0 {
		return false, errors.New("scheduler PostgreSQL: invalid task lock request")
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	key := AdvisoryKeyForTask(name)
	life, cancel := context.WithCancel(ctx)
	if !l.reserve(key, cancel) {
		cancel()
		return false, nil
	}
	query, done := context.WithTimeout(life, l.config.Timeout)
	conn, err := l.connect(query)
	var locked bool
	if err == nil && conn != nil {
		_, err = conn.Exec(query, "SET idle_session_timeout = '15s'")
		if err == nil {
			err = conn.QueryRow(query, "SELECT pg_try_advisory_lock($1, $2)", l.config.LockClassID, key).Scan(&locked)
		}
	}
	done()
	if !locked {
		defer l.release(key, cancel, conn)
		if (err != nil || conn == nil) && l.config.RunUncoordinatedOnLockError && life.Err() == nil {
			return true, run(life)
		}
		return false, nil
	}

	monitorDone, monitorStop := make(chan struct{}), make(chan struct{})
	go l.monitor(life, cancel, conn, monitorDone, monitorStop)
	finish := func() {
		// Finish an in-flight heartbeat before unlocking. Cancelling a pgx query
		// can close the session before it acknowledges the advisory unlock.
		close(monitorStop)
		<-monitorDone
		unlock, done := context.WithTimeout(context.Background(), l.config.Timeout)
		_, _ = conn.Exec(unlock, "SELECT pg_advisory_unlock($1, $2)", l.config.LockClassID, key)
		done()
		l.release(key, cancel, conn)
	}
	handoff := false
	defer func() {
		if !handoff {
			finish()
		}
	}()
	if err := life.Err(); err != nil {
		return false, err
	}
	err = run(life)
	if err == nil {
		err = life.Err()
	}
	if err != nil || hold == 0 {
		return true, err
	}
	handoff = true
	go func() {
		defer finish()
		timer := time.NewTimer(hold)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-life.Done():
		}
	}()
	return true, nil
}

func (l *Lock) reserve(key int32, cancel context.CancelFunc) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || len(l.active) >= l.config.MaxSessions || l.active[key] != nil {
		return false
	}
	l.active[key] = cancel
	return true
}

func (l *Lock) monitor(ctx context.Context, cancel context.CancelFunc, conn *pgx.Conn, done chan<- struct{}, stop <-chan struct{}) {
	defer close(done)
	ticker := time.NewTicker(l.config.Heartbeat)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ctx.Done():
			return
		case <-ticker.C:
			query, done := context.WithTimeout(context.Background(), l.config.Timeout)
			_, err := conn.Exec(query, "SELECT 1")
			done()
			if err != nil {
				cancel()
				return
			}
		}
	}
}

func (l *Lock) release(key int32, cancel context.CancelFunc, conn *pgx.Conn) {
	cancel()
	if conn != nil {
		shutdown, done := context.WithTimeout(context.Background(), l.config.Timeout)
		_ = conn.Close(shutdown)
		done()
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.active, key)
	if l.closed && len(l.active) == 0 {
		close(l.done)
	}
}

// Close stops new runs and cancels all existing task contexts and hold windows.
func (l *Lock) Close(ctx context.Context) error {
	l.mu.Lock()
	if !l.closed {
		l.closed = true
		if len(l.active) == 0 {
			close(l.done)
		}
		for _, cancel := range l.active {
			cancel()
		}
	}
	l.mu.Unlock()
	select {
	case <-l.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
