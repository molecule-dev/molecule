// Package postgresql elects a leader using a dedicated PostgreSQL advisory lock.
package postgresql

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/molecule-dev/molecule/go/core/instanceleadership"
)

type Config struct {
	URL    string
	LockID int64
	// Connect supplies a dedicated connection using host-owned credentials.
	// It is mutually exclusive with URL and must never return a pooled connection.
	Connect       func(context.Context) (*pgx.Conn, error)
	IdleTimeout   time.Duration
	RetryInterval time.Duration
	Heartbeat     time.Duration
	QueryTimeout  time.Duration
}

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

// Factory creates a new dedicated connection for each session.
func Factory(config Config) (instanceleadership.Factory, error) {
	if config.LockID == 0 || (config.Connect == nil) == (config.URL == "") {
		return nil, errors.New("leadership PostgreSQL: specify a unique lock ID and one connection source")
	}
	if config.IdleTimeout == 0 {
		config.IdleTimeout = 15 * time.Second
	}
	if config.IdleTimeout < time.Millisecond || config.IdleTimeout.Milliseconds() > 2147483647 {
		return nil, errors.New("leadership PostgreSQL: invalid idle session timeout")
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
		conn, err := connect(ctx)
		if err != nil || conn == nil {
			return nil, errors.New("leadership PostgreSQL: could not open dedicated connection")
		}
		if _, err := conn.Exec(ctx, "SELECT set_config('idle_session_timeout', $1, false)",
			strconv.FormatInt(config.IdleTimeout.Milliseconds(), 10)); err != nil {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			_ = conn.Close(cleanup)
			return nil, errors.New("leadership PostgreSQL: could not configure dedicated connection")
		}
		return &session{conn: conn, lockID: config.LockID}, nil
	}, nil
}

type session struct {
	conn   *pgx.Conn
	lockID int64
	locked bool
}

func (s *session) TryLock(ctx context.Context) (bool, error) {
	if s.locked {
		err := s.Check(ctx)
		return err == nil, err
	}
	err := s.conn.QueryRow(ctx, "SELECT pg_try_advisory_lock($1)", s.lockID).Scan(&s.locked)
	if err != nil {
		return false, errors.New("leadership PostgreSQL: advisory lock query failed")
	}
	return s.locked, nil
}

func (s *session) Check(ctx context.Context) error {
	if _, err := s.conn.Exec(ctx, "SELECT 1"); err != nil {
		return errors.New("leadership PostgreSQL: heartbeat failed")
	}
	return nil
}

func (s *session) Close(ctx context.Context) error {
	if err := s.conn.Close(ctx); err != nil {
		return errors.New("leadership PostgreSQL: failed to close dedicated connection")
	}
	return nil
}

var _ instanceleadership.Session = (*session)(nil)
