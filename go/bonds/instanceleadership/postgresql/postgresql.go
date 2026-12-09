// Package postgresql elects a leader using a dedicated PostgreSQL advisory lock.
package postgresql

import (
	"context"
	"errors"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/molecule-dev/molecule/go/core/instanceleadership"
)

type Config struct {
	URL    string `json:"-"`
	LockID int64
	// Connect supplies a dedicated connection using host-owned credentials.
	// It is mutually exclusive with URL and must never return a pooled connection.
	Connect       func(context.Context) (*pgx.Conn, error) `json:"-"`
	IdleTimeout   time.Duration
	RetryInterval time.Duration
	Heartbeat     time.Duration
	QueryTimeout  time.Duration
}

func (Config) String() string     { return "PostgreSQL leadership configuration" }
func (c Config) GoString() string { return c.String() }

func New(config Config) (*instanceleadership.Election, error) {
	if config.Heartbeat == 0 {
		config.Heartbeat = 5 * time.Second
	}
	if config.IdleTimeout == 0 {
		config.IdleTimeout = 15 * time.Second
	}
	if config.Heartbeat < time.Millisecond || config.Heartbeat >= config.IdleTimeout/2 {
		return nil, errors.New("leadership PostgreSQL: idle timeout must exceed twice the heartbeat")
	}
	open, err := Factory(config)
	if err != nil {
		return nil, err
	}
	return instanceleadership.New(instanceleadership.Config{Open: open, RetryInterval: config.RetryInterval,
		Heartbeat: config.Heartbeat, RequestTimeout: config.QueryTimeout})
}

// Factory creates a new dedicated connection for each session. With no explicit
// connection source it uses DATABASE_URL.
func Factory(config Config) (instanceleadership.Factory, error) {
	if config.Connect == nil && config.URL == "" {
		config.URL = os.Getenv("DATABASE_URL")
	}
	if config.LockID == 0 || (config.Connect == nil) == (config.URL == "") {
		return nil, errors.New("leadership PostgreSQL: specify a unique lock ID and one connection source")
	}
	if config.IdleTimeout == 0 {
		config.IdleTimeout = 15 * time.Second
	}
	if config.IdleTimeout < time.Millisecond || config.IdleTimeout.Milliseconds() > 2147483647 {
		return nil, errors.New("leadership PostgreSQL: invalid idle session timeout")
	}
	if config.QueryTimeout < 0 {
		return nil, errors.New("leadership PostgreSQL: invalid query timeout")
	}
	if config.QueryTimeout == 0 {
		config.QueryTimeout = 5 * time.Second
	}
	connect := config.Connect
	if connect == nil {
		settings, err := pgx.ParseConfig(config.URL)
		if err != nil {
			return nil, errors.New("leadership PostgreSQL: invalid connection settings")
		}
		connect = func(ctx context.Context) (*pgx.Conn, error) { return pgx.ConnectConfig(ctx, settings.Copy()) }
	}
	return func(ctx context.Context) (instanceleadership.Session, error) {
		request, cancel := context.WithTimeout(ctx, config.QueryTimeout)
		defer cancel()
		conn, err := connect(request)
		if err != nil || conn == nil {
			closeFailedConnection(ctx, conn)
			return nil, errors.New("leadership PostgreSQL: could not open dedicated connection")
		}
		if _, err := conn.Exec(request, "SELECT set_config('idle_session_timeout', $1, false)",
			strconv.FormatInt(config.IdleTimeout.Milliseconds(), 10)); err != nil {
			closeFailedConnection(ctx, conn)
			return nil, errors.New("leadership PostgreSQL: could not configure dedicated connection")
		}
		return &session{conn: conn, lockID: config.LockID, timeout: config.QueryTimeout}, nil
	}, nil
}

func closeFailedConnection(ctx context.Context, conn *pgx.Conn) {
	if conn != nil {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_ = conn.Close(cleanup)
	}
}

type session struct {
	mu      sync.Mutex
	conn    *pgx.Conn
	lockID  int64
	timeout time.Duration
	locked  bool
}

func (s *session) TryLock(ctx context.Context) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn == nil {
		return false, errClosed
	}
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	if s.locked {
		err := s.heartbeat(ctx)
		return err == nil, err
	}
	err := s.conn.QueryRow(ctx, "SELECT pg_try_advisory_lock($1)", s.lockID).Scan(&s.locked)
	if err != nil {
		return false, errors.New("leadership PostgreSQL: advisory lock query failed")
	}
	return s.locked, nil
}

var errClosed = errors.New("leadership PostgreSQL: dedicated connection is closed")

func (s *session) Check(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn == nil {
		return errClosed
	}
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	return s.heartbeat(ctx)
}

func (s *session) heartbeat(ctx context.Context) error {
	if _, err := s.conn.Exec(ctx, "SELECT 1"); err != nil {
		return errors.New("leadership PostgreSQL: heartbeat failed")
	}
	return nil
}

func (s *session) Close(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn == nil {
		return nil
	}
	conn, locked := s.conn, s.locked
	s.conn, s.locked = nil, false
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	var unlockErr error
	if locked && !conn.IsClosed() {
		// A socket close can return before PostgreSQL has torn down the session.
		// Release the advisory lock explicitly so a waiting peer can acquire it.
		var unlocked bool
		if err := conn.QueryRow(ctx, "SELECT pg_advisory_unlock($1)", s.lockID).Scan(&unlocked); err != nil || !unlocked {
			unlockErr = errors.New("leadership PostgreSQL: could not confirm advisory lock release")
		}
	}
	if err := conn.Close(ctx); err != nil {
		return errors.Join(unlockErr, errors.New("leadership PostgreSQL: failed to close dedicated connection"))
	}
	return unlockErr
}

var _ instanceleadership.Session = (*session)(nil)
