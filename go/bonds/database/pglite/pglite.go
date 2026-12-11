// Package pglite provides PostgreSQL wire access to a local PGlite engine.
// Open connects to a separately managed loopback service. OpenEmbedded owns
// the engine and its private Unix socket for the lifetime of the pool.
package pglite

import (
	"context"
	"errors"
	"net"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/lifecycle"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

var ErrConfig = errors.New("pglite: configure a local PGlite PostgreSQL socket URL")

const defaultAcquireTimeout = 10 * time.Second

type Config struct {
	URL            string            `json:"-"`
	ObserveFailure database.Observer `json:"-"`
	// Int8AsString returns bigint values as decimal text for JavaScript consumers.
	Int8AsString bool
	// AcquireTimeout defaults to ten seconds for the engine's single connection.
	AcquireTimeout time.Duration
}

func (Config) String() string     { return "pglite socket configuration" }
func (c Config) GoString() string { return c.String() }

type Pool struct{ *postgresql.Pool }

var (
	_ database.Pool   = (*Pool)(nil)
	_ database.Stores = (*Pool)(nil)
)

func Open(ctx context.Context, address string) (database.Pool, error) {
	return OpenConfig(ctx, Config{URL: address})
}

func OpenConfig(ctx context.Context, cfg Config) (*Pool, error) {
	if cfg.URL == "" {
		cfg.URL = os.Getenv(SocketURLKey)
	}
	address, err := connectionURL(cfg.URL)
	if err != nil {
		return nil, err
	}
	return openPool(ctx, address, cfg)
}

func openPool(ctx context.Context, address string, cfg Config) (*Pool, error) {
	if cfg.AcquireTimeout < 0 {
		return nil, ErrConfig
	}
	if cfg.AcquireTimeout == 0 {
		cfg.AcquireTimeout = defaultAcquireTimeout
	}
	pool, err := postgresql.OpenConfig(ctx, postgresql.Config{URL: address, AcquireTimeout: cfg.AcquireTimeout,
		LastSimpleQueryResult: true, ObserveFailure: failureObserver(cfg.ObserveFailure), Int8AsString: cfg.Int8AsString})
	if err != nil {
		return nil, err
	}
	return &Pool{Pool: pool}, nil
}

func failureObserver(observe database.Observer) database.Observer {
	if observe == nil {
		return nil
	}
	return func(failure database.Failure) {
		failure.Bond = "database-pglite"
		observe(failure)
	}
}

func reportConnectFailure(observe database.Observer, err error) {
	if observe == nil || err == nil {
		return
	}
	code := "DatabaseError"
	switch {
	case errors.Is(err, context.Canceled):
		code = "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		code = "deadline"
	}
	observe(database.Failure{Bond: "database-pglite", Operation: "connect", Code: code})
}

// RegisterLifecycle installs PGlite's readiness check and ordered shutdown hook.
func (p *Pool) RegisterLifecycle(bindings *processlifecycle.Bindings) (func(), error) {
	return lifecycle.Register(bindings, p, "the local PGlite engine accepts a query")
}

func connectionURL(raw string) (string, error) {
	target, err := url.Parse(raw)
	if err != nil || target.Hostname() == "" || (target.Scheme != "postgres" && target.Scheme != "postgresql") ||
		target.Port() == "" || target.Fragment != "" || target.Opaque != "" || target.User == nil {
		return "", ErrConfig
	}
	host := target.Hostname()
	ip := net.ParseIP(host)
	if !strings.EqualFold(host, "localhost") && (ip == nil || !ip.IsLoopback()) {
		return "", ErrConfig
	}
	options, err := url.ParseQuery(target.RawQuery)
	if err != nil {
		return "", ErrConfig
	}
	for key := range options {
		switch key {
		case "application_name", "connect_timeout", "statement_timeout", "idle_in_transaction_session_timeout",
			"pool_min_conns", "pool_max_conns", "default_query_exec_mode", "sslmode":
		default:
			return "", ErrConfig
		}
	}
	// A PGlite instance owns one PostgreSQL engine. Keep a single wire session
	// and describe parameter types without reusing named prepare state.
	options.Set("pool_min_conns", "0")
	options.Set("pool_max_conns", "1")
	options.Set("default_query_exec_mode", "describe_exec")
	options.Set("sslmode", "disable")
	target.RawQuery = options.Encode()
	return target.String(), nil
}
