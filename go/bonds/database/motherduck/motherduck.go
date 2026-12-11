// Package motherduck connects the DuckDB store to a MotherDuck catalog.
package motherduck

import (
	"context"
	"errors"
	"io/fs"
	"maps"
	"os"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/duckdb"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/lifecycle"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlstore"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

const (
	DefaultTokenEnv         = "MOTHERDUCK_TOKEN"
	DefaultConnectionString = "md:"
)

type Config struct {
	ConnectionString string `json:"-"`
	Token            string `json:"-"`
	TokenEnv         string
	AcquireTimeout   time.Duration
	Settings         map[string]string `json:"-"`
	ObserveFailure   database.Observer `json:"-"`
}

func (Config) String() string     { return "MotherDuck database configuration" }
func (c Config) GoString() string { return c.String() }

// SQLCapabilities reports the DuckDB migration capabilities shared by MotherDuck.
func SQLCapabilities() database.SQLCapabilities {
	return database.SQLCapabilities{
		database.ForeignKeyAction: {
			Support: database.SQLUnsupported,
			Note: "DuckDB rejects ON DELETE and ON UPDATE CASCADE, SET NULL and SET DEFAULT at " +
				"parse time and has no triggers, so a cascading or nulling delete cannot be " +
				"reproduced. Select a database provider that enforces referential actions, or " +
				"remove the resource whose schema needs them.",
		},
		database.PartialIndex: {
			Support: database.SQLTranslated,
			Note: "Applied as a full index on the same columns. The WHERE clause only narrows " +
				"which rows the index covers, so query results are identical without it.",
		},
		database.UniquePartialIndex: {
			Support: database.SQLTranslated,
			Note: "Applied as a UNIQUE index over CASE WHEN <predicate> THEN <column> END for each " +
				"indexed column. Rows outside the predicate get NULL keys, which DuckDB keeps " +
				"distinct, so exactly the rows PostgreSQL would constrain are constrained.",
		},
	}
}

// SecretDefinitions describes the hosted catalog and the token needed to open it.
func SecretDefinitions() []secrets.Definition {
	required, optional := true, false
	defaultCatalog := DefaultConnectionString
	return []secrets.Definition{
		{
			Key:         DefaultTokenEnv,
			Description: `MotherDuck token — Create one in the MotherDuck UI (app.motherduck.com): Settings → "+ Create token". Read/Write by default, or Read Scaling; expiry optional.`,
			HelpURL:     "https://motherduck.com/docs/key-tasks/authenticating-and-connecting-to-motherduck/authenticating-to-motherduck",
			Required:    &required,
			Example:     "eyJhbGciOiJSUzI1NiIs… (the token the UI shows once at creation)",
		},
		{
			Key:         "MOTHERDUCK_DATABASE",
			Description: `MotherDuck database — The md: connection string: "md:" for the default database, or "md:my_db".`,
			Required:    &optional,
			Example:     "md:my_db",
			Default:     &defaultCatalog,
		},
	}
}

// ChooseConnectionString resolves the md: connection string from config, then
// MOTHERDUCK_DATABASE, then DefaultConnectionString.
func ChooseConnectionString(config Config) string {
	if config.ConnectionString != "" {
		return config.ConnectionString
	}
	if value := os.Getenv("MOTHERDUCK_DATABASE"); value != "" {
		return value
	}
	return DefaultConnectionString
}

// ResolveToken resolves the token from config or the configured token env var
// without inspecting the driver's lowercase motherduck_token fallback.
func ResolveToken(config Config) (string, bool) {
	if config.Token != "" {
		return config.Token, true
	}
	env := config.TokenEnv
	if env == "" {
		env = DefaultTokenEnv
	}
	value := os.Getenv(env)
	return value, value != ""
}

func resolve(cfg Config) (Config, error) {
	cfg.ConnectionString = ChooseConnectionString(cfg)
	if cfg.TokenEnv == "" {
		cfg.TokenEnv = DefaultTokenEnv
	}
	if token, ok := ResolveToken(cfg); ok {
		cfg.Token = token
	} else {
		cfg.Token = os.Getenv("motherduck_token")
	}
	if cfg.Token == "" {
		service := secrets.New(nil)
		if err := service.Register(SecretDefinitions()...); err != nil {
			return Config{}, errors.Join(duckdb.ErrConfig, err)
		}
		return Config{}, errors.Join(duckdb.ErrConfig, service.NotConfigured(DefaultTokenEnv, "the MotherDuck database"))
	}
	return cfg, nil
}

func failureObserver(observe database.Observer) database.Observer {
	if observe == nil {
		return nil
	}
	return func(failure database.Failure) {
		failure.Bond = "database-motherduck"
		observe(failure)
	}
}

func reportFailure(observe database.Observer, operation string, err error) {
	if observe == nil || err == nil {
		return
	}
	code := "error"
	var missing *secrets.ConfigError
	var unique *database.UniqueViolation
	switch {
	case errors.As(err, &missing):
		code = missing.ErrorKey()
	case errors.As(err, &unique):
		code = "unique"
	case errors.Is(err, context.Canceled):
		code = "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		code = "deadline"
	case errors.Is(err, duckdb.ErrConfig):
		code = "config"
	case errors.Is(err, duckdb.ErrConflict):
		code = "conflict"
	case errors.Is(err, duckdb.ErrAcquire):
		code = "acquire"
	case errors.Is(err, duckdb.ErrClosed):
		code = "closed"
	}
	observe(database.Failure{Bond: "database-motherduck", Operation: operation, Code: code})
}

func Open(ctx context.Context, config Config) (*duckdb.Pool, error) {
	cfg, err := resolve(config)
	if err != nil {
		reportFailure(config.ObserveFailure, "connect", err)
		return nil, err
	}
	pool, err := duckdb.OpenMotherDuck(ctx, duckdb.MotherDuckConfig{
		ConnectionString: cfg.ConnectionString, Token: cfg.Token, AcquireTimeout: cfg.AcquireTimeout,
		Settings: cfg.Settings, ObserveFailure: failureObserver(cfg.ObserveFailure),
	})
	if err != nil {
		reportFailure(cfg.ObserveFailure, "connect", err)
		return nil, err
	}
	return pool, nil
}

// Pool is a lazy MotherDuck database pool whose credentials and connection are
// resolved on first use rather than at construction time.
type Pool struct {
	config Config
	open   func(context.Context, Config) (*duckdb.Pool, error)

	mu      sync.Mutex
	pool    *duckdb.Pool
	opening chan struct{}
	closed  bool
}

var (
	_ database.Pool              = (*Pool)(nil)
	_ database.InteractivePool   = (*Pool)(nil)
	_ database.Stores            = (*Pool)(nil)
	_ database.SchemaInspector   = (*Pool)(nil)
	_ database.RowLockSQL        = (*Pool)(nil)
	_ database.MigrationProvider = (*Pool)(nil)
)

// New returns a lazily-opened MotherDuck pool. Tokens and environment variables
// are read on first use, matching createPool() in the TypeScript bond.
func New(config Config) *Pool {
	return newWithOpener(config, Open)
}

func newWithOpener(config Config, opener func(context.Context, Config) (*duckdb.Pool, error)) *Pool {
	cfg := config
	cfg.Settings = maps.Clone(config.Settings)
	return &Pool{config: cfg, open: opener}
}

func (*Pool) String() string     { return "MotherDuck database pool" }
func (p *Pool) GoString() string { return p.String() }

// Created reports whether the underlying MotherDuck connection has been opened.
func (p *Pool) Created() bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.pool != nil
}

func (p *Pool) ensure(ctx context.Context) (*duckdb.Pool, error) {
	if p == nil {
		return nil, duckdb.ErrClosed
	}
	for {
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			return nil, duckdb.ErrClosed
		}
		if p.pool != nil {
			pool := p.pool
			p.mu.Unlock()
			return pool, nil
		}
		if p.opening != nil {
			wait := p.opening
			p.mu.Unlock()
			select {
			case <-wait:
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		wait := make(chan struct{})
		p.opening = wait
		cfg := p.config
		opener := p.open
		p.mu.Unlock()

		opened, err := opener(ctx, cfg)

		p.mu.Lock()
		p.opening = nil
		if err == nil {
			if p.closed {
				p.mu.Unlock()
				close(wait)
				_ = opened.Close()
				return nil, duckdb.ErrClosed
			}
			p.pool = opened
		}
		p.mu.Unlock()
		close(wait)
		if err != nil {
			return nil, err
		}
		return opened, nil
	}
}

func (*Pool) SQLCapabilities() database.SQLCapabilities { return SQLCapabilities() }

func (*Pool) ForUpdateClause() string { return "" }

// DataStore returns a DuckDB-compatible DataStore backed by this lazy pool.
func (p *Pool) DataStore() database.DataStore { return NewStore(p) }

// NewStore creates a MotherDuck DataStore over pool (identical to DuckDB's store).
func NewStore(pool database.Pool) database.DataStore { return sqlstore.NewDuckDB(pool) }

func (p *Pool) Ping(ctx context.Context) error {
	if transaction.PoolInContext(ctx, p) {
		return database.ErrTransactionContext
	}
	pool, err := p.ensure(ctx)
	if err != nil {
		return err
	}
	return pool.Ping(ctx)
}

func (p *Pool) Exec(ctx context.Context, statement string, params ...any) (int64, error) {
	if transaction.PoolInContext(ctx, p) {
		return 0, database.ErrTransactionContext
	}
	pool, err := p.ensure(ctx)
	if err != nil {
		return 0, err
	}
	return pool.Exec(ctx, statement, params...)
}

func (p *Pool) Query(ctx context.Context, statement string, params ...any) (database.Rows, error) {
	if transaction.PoolInContext(ctx, p) {
		return database.Rows{}, database.ErrTransactionContext
	}
	pool, err := p.ensure(ctx)
	if err != nil {
		return database.Rows{}, err
	}
	return pool.Query(ctx, statement, params...)
}

func (p *Pool) Connect(ctx context.Context) (database.Connection, error) {
	if transaction.PoolInContext(ctx, p) {
		return nil, database.ErrTransactionContext
	}
	pool, err := p.ensure(ctx)
	if err != nil {
		return nil, err
	}
	return pool.Connect(ctx)
}

func (p *Pool) Begin(ctx context.Context) (database.Transaction, error) {
	if transaction.PoolInContext(ctx, p) {
		return nil, database.ErrNestedTransaction
	}
	pool, err := p.ensure(ctx)
	if err != nil {
		return nil, err
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		reportFailure(p.config.ObserveFailure, "begin", err)
		return nil, err
	}
	return tx, nil
}

func (p *Pool) WithinTransaction(ctx context.Context, run func(context.Context, database.Transaction) error) error {
	return transaction.Within(ctx, p, run)
}

func (p *Pool) TableColumns(ctx context.Context, table string) ([]string, error) {
	pool, err := p.ensure(ctx)
	if err != nil {
		return nil, err
	}
	return pool.TableColumns(ctx, table)
}

func (p *Pool) Migrate(ctx context.Context, root fs.FS, dir string) error {
	return p.MigrateNamespace(ctx, root, dir, "")
}

func (p *Pool) MigrateNamespace(ctx context.Context, root fs.FS, dir, namespace string) error {
	pool, err := p.ensure(ctx)
	if err != nil {
		return err
	}
	return pool.MigrateNamespace(ctx, root, dir, namespace)
}

// RunMigrations applies ordered SQL files using DuckDB's ledger and dialect translation.
func (p *Pool) RunMigrations(ctx context.Context, root fs.FS, dir string, options database.MigrationOptions) error {
	return p.MigrateNamespace(ctx, root, dir, options.Namespace)
}

// Close closes the underlying pool if opened and prevents future opens without
// forcing a connection on an unused lazy pool.
func (p *Pool) Close() error {
	if p == nil {
		return nil
	}
	p.mu.Lock()
	p.closed = true
	pool := p.pool
	p.pool = nil
	wait := p.opening
	p.mu.Unlock()
	if wait != nil {
		<-wait
	}
	if pool == nil {
		return nil
	}
	err := pool.Close()
	if err != nil {
		reportFailure(p.config.ObserveFailure, "disconnect", err)
	}
	return err
}

// RegisterLifecycle installs the readiness check and ordered shutdown hook for this pool.
func (p *Pool) RegisterLifecycle(bindings *processlifecycle.Bindings) (func(), error) {
	return lifecycle.Register(bindings, p, "MotherDuck accepts a query")
}

// RunMigrationsOn applies ordered SQL migration files to an existing DuckDB/MotherDuck pool.
func RunMigrationsOn(ctx context.Context, pool *duckdb.Pool, root fs.FS, dir string, options database.MigrationOptions) error {
	if pool == nil {
		return duckdb.ErrClosed
	}
	return pool.MigrateNamespace(ctx, root, dir, options.Namespace)
}

// NewMigrator returns a database.Migrator that opens a MotherDuck pool from
// config, applies the migrations, and closes the pool when done.
func NewMigrator(config Config) database.Migrator {
	return newMigratorWithOpener(config, Open)
}

func newMigratorWithOpener(config Config, opener func(context.Context, Config) (*duckdb.Pool, error)) database.Migrator {
	return func(ctx context.Context, root fs.FS, dir string, options database.MigrationOptions) error {
		pool := newWithOpener(config, opener)
		err := pool.RunMigrations(ctx, root, dir, options)
		return errors.Join(err, pool.Close())
	}
}
