// Package duckdb supplies a serialized native DuckDB database pool.
package duckdb

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlstore"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
)

var (
	ErrConfig      = errors.New("duckdb: invalid database configuration")
	ErrUnavailable = errors.New("duckdb: native driver unavailable")
	ErrConflict    = errors.New("duckdb: file already open with different settings")
	ErrClosed      = errors.New("duckdb: pool is closed")
	ErrAcquire     = errors.New("duckdb: timed out waiting for the database connection")
	ErrQuery       = errors.New("duckdb: statement failed")
)

const (
	DefaultPath    = "./data/app.duckdb"
	DefaultMemory  = "1GB"
	DefaultThreads = 4
	DefaultAcquire = 30 * time.Second
)

var (
	validSetting = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
	validMemory  = regexp.MustCompile(`(?i)^[0-9]+(?:\.[0-9]+)? *([kmgt]?i?b|bytes)?$`)
)

type Config struct {
	Path           string
	MemoryLimit    string
	Threads        int
	ReadOnly       bool
	Settings       map[string]string
	AcquireTimeout time.Duration
	ObserveFailure database.Observer
}

type instance struct {
	db   *sql.DB
	key  string
	refs int
}

var instanceCache = struct {
	sync.Mutex
	byPath           map[string]*instance
	remoteIdentities map[string]string
}{byPath: make(map[string]*instance), remoteIdentities: make(map[string]string)}

type Pool struct {
	path    string
	backend *instance
	acquire time.Duration
	observe database.Observer
	closed  atomic.Bool
}

var (
	_ database.Pool            = (*Pool)(nil)
	_ database.Stores          = (*Pool)(nil)
	_ database.SchemaInspector = (*Pool)(nil)
)

func Open(ctx context.Context, path string) (database.Pool, error) {
	return OpenConfig(ctx, Config{Path: path})
}

func OpenConfig(ctx context.Context, cfg Config) (*Pool, error) {
	path, settings, err := databaseConfig(cfg)
	if err != nil {
		return nil, err
	}
	if cfg.AcquireTimeout == 0 {
		cfg.AcquireTimeout = DefaultAcquire
	}
	if cfg.AcquireTimeout < 0 {
		return nil, ErrConfig
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	memory := path == ":memory:"
	var backend *instance
	if memory {
		backend, err = openInstance(path, settings)
	} else {
		options, _ := url.ParseQuery(settings)
		if !strings.EqualFold(options.Get("access_mode"), "READ_ONLY") {
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				return nil, ErrConfig
			}
		}
		backend, err = openFile(path, settings, settings, false)
	}
	if err != nil {
		return nil, err
	}
	pool := &Pool{path: path, backend: backend, acquire: cfg.AcquireTimeout, observe: cfg.ObserveFailure}
	if err := pool.Ping(ctx); err != nil {
		return nil, errors.Join(err, pool.Close())
	}
	return pool, nil
}

func databaseConfig(cfg Config) (string, string, error) {
	path := cfg.Path
	if path == "" {
		path = os.Getenv("DUCKDB_PATH")
		if path == "" {
			path = DefaultPath
		}
	}
	if strings.TrimSpace(path) == "" || strings.ContainsAny(path, "?#%\r\n\x00") || path == ":memory:" && cfg.ReadOnly {
		return "", "", ErrConfig
	}
	if path != ":memory:" {
		absolute, err := filepath.Abs(path)
		if err != nil {
			return "", "", ErrConfig
		}
		if resolved, err := filepath.EvalSymlinks(absolute); err == nil {
			absolute = resolved
		} else if parent, err := filepath.EvalSymlinks(filepath.Dir(absolute)); err == nil {
			absolute = filepath.Join(parent, filepath.Base(absolute))
		}
		path = absolute
	}
	if cfg.MemoryLimit == "" {
		cfg.MemoryLimit = os.Getenv("DUCKDB_MEMORY_LIMIT")
		if cfg.MemoryLimit == "" {
			cfg.MemoryLimit = DefaultMemory
		}
	}
	if cfg.Threads == 0 {
		cfg.Threads = DefaultThreads
		if raw := os.Getenv("DUCKDB_THREADS"); raw != "" {
			value, err := strconv.Atoi(raw)
			if err != nil {
				return "", "", ErrConfig
			}
			cfg.Threads = value
		}
	}
	if !validMemory.MatchString(cfg.MemoryLimit) || cfg.Threads < 1 || cfg.Threads > 128 {
		return "", "", ErrConfig
	}
	settings := url.Values{"memory_limit": {cfg.MemoryLimit}, "threads": {strconv.Itoa(cfg.Threads)}}
	for k, v := range cfg.Settings {
		if !validSetting.MatchString(k) || len(v) > 4096 || strings.ContainsAny(v, "\r\n\x00") {
			return "", "", ErrConfig
		}
		settings.Set(k, v)
	}
	if cfg.ReadOnly {
		settings.Set("access_mode", "READ_ONLY")
	}
	return path, settings.Encode(), nil
}

func openFile(path, settings, identity string, remote bool) (*instance, error) {
	instanceCache.Lock()
	defer instanceCache.Unlock()
	if previous := instanceCache.remoteIdentities[path]; remote && previous != "" && previous != identity {
		return nil, ErrConflict
	}
	if existing := instanceCache.byPath[path]; existing != nil {
		if existing.key != identity {
			return nil, ErrConflict
		}
		existing.refs++
		return existing, nil
	}
	opened, err := openInstance(path, settings)
	if err != nil {
		return nil, err
	}
	opened.key = identity
	instanceCache.byPath[path] = opened
	if remote {
		instanceCache.remoteIdentities[path] = identity
	}
	return opened, nil
}

func openInstance(path, settings string) (*instance, error) {
	db, err := openDriver(path + "?" + settings)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	return &instance{db: db, key: settings, refs: 1}, nil
}

func (p *Pool) Close() error {
	if !p.closed.CompareAndSwap(false, true) {
		return nil
	}
	if p.path == ":memory:" {
		return p.backend.db.Close()
	}
	instanceCache.Lock()
	defer instanceCache.Unlock()
	p.backend.refs--
	if p.backend.refs == 0 {
		delete(instanceCache.byPath, p.path)
		return p.backend.db.Close()
	}
	return nil
}

func (p *Pool) acquireConnection(ctx context.Context) (*sql.Conn, error) {
	if p.closed.Load() {
		return nil, ErrClosed
	}
	if transaction.PoolInContext(ctx, p) {
		return nil, database.ErrTransactionContext
	}
	checkout, cancel := context.WithTimeout(ctx, p.acquire)
	defer cancel()
	conn, err := p.backend.db.Conn(checkout)
	if err == nil {
		if p.closed.Load() {
			_ = conn.Close()
			return nil, ErrClosed
		}
		return conn, nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if checkout.Err() != nil {
		return nil, ErrAcquire
	}
	return nil, ErrQuery
}

func (p *Pool) Ping(ctx context.Context) error {
	conn, err := p.acquireConnection(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	return normalizeError(ctx, conn.PingContext(ctx))
}

func (p *Pool) DataStore() database.DataStore { return sqlstore.NewDuckDB(p) }

// DuckDB serializes resource writes on one database connection per file.
func (*Pool) ForUpdateClause() string { return "" }

func (p *Pool) Exec(ctx context.Context, statement string, params ...any) (int64, error) {
	conn, err := p.acquireConnection(ctx)
	if err != nil {
		return 0, err
	}
	defer conn.Close()
	return executor{sql: conn, pool: p}.Exec(ctx, statement, params...)
}

func (p *Pool) Query(ctx context.Context, statement string, params ...any) (database.Rows, error) {
	conn, err := p.acquireConnection(ctx)
	if err != nil {
		return database.Rows{}, err
	}
	defer conn.Close()
	return executor{sql: conn, pool: p}.Query(ctx, statement, params...)
}

func (p *Pool) Connect(ctx context.Context) (database.Connection, error) {
	conn, err := p.acquireConnection(ctx)
	if err != nil {
		return nil, err
	}
	return &connection{executor: executor{sql: conn, pool: p}, conn: conn}, nil
}

func (p *Pool) Begin(ctx context.Context) (database.Transaction, error) {
	if transaction.PoolInContext(ctx, p) {
		return nil, database.ErrNestedTransaction
	}
	conn, err := p.acquireConnection(ctx)
	if err != nil {
		return nil, err
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		_ = conn.Close()
		return nil, normalizeError(ctx, err)
	}
	return &txHandle{executor: executor{sql: tx, pool: p}, conn: conn, tx: tx}, nil
}

func (p *Pool) WithinTransaction(ctx context.Context, run func(context.Context, database.Transaction) error) error {
	return transaction.Within(ctx, p, run)
}

func (p *Pool) TableColumns(ctx context.Context, table string) ([]string, error) {
	return tableColumns(ctx, p, table)
}
