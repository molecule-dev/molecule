// Package postgresql implements the database pool contract using pgx.
package postgresql

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlstore"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
)

// Config configures the PostgreSQL connection pool.
type Config struct {
	URL            string `json:"-"`
	MaxConnections int32
	// AcquireTimeout limits how long an operation may wait to reserve a connection.
	// A zero duration uses the caller's context without an additional limit.
	AcquireTimeout time.Duration
	// LastSimpleQueryResult returns the final result when an unparameterized SQL
	// string contains several commands. Used by the PGlite compatibility bond.
	LastSimpleQueryResult bool
	// Int8AsString preserves 64-bit integer precision for callers serializing to JavaScript.
	Int8AsString   bool
	ObserveFailure database.Observer
}

func (Config) String() string       { return "PostgreSQL pool configuration" }
func (cfg Config) GoString() string { return cfg.String() }

// Pool owns the PostgreSQL connections and their operation observer.
type Pool struct {
	pool                  *pgxpool.Pool
	acquireTimeout        time.Duration
	lastSimpleQueryResult bool
	int8AsString          bool
	columnDecoders        map[uint32]database.ColumnDecoder
	observe               database.Observer
	lease                 *poolLease
}

var (
	_ database.Pool              = (*Pool)(nil)
	_ database.Stores            = (*Pool)(nil)
	_ database.TimeBucketSQL     = (*Pool)(nil)
	_ database.CalendarBucketSQL = (*Pool)(nil)
)

func (*Pool) TimeBucketExpression(column string, widthSeconds int) string {
	return fmt.Sprintf("date_bin(INTERVAL '%d seconds', %s, TIMESTAMPTZ '1970-01-01 00:00:00+00')", widthSeconds, column)
}

func (*Pool) CalendarBucketExpression(column, interval string) (string, error) {
	switch interval {
	case "hour", "day", "week", "month", "year":
		return "date_trunc('" + interval + "', CAST(" + column + " AS timestamptz), 'UTC')", nil
	default:
		return "", errors.New("database: unsupported calendar interval")
	}
}

func (*Pool) ForUpdateClause() string { return " FOR UPDATE" }

func (*Pool) UUIDDefaultExpression() string { return "gen_random_uuid()" }

// Open opens and validates the PostgreSQL connection pool.
func Open(ctx context.Context, url string) (database.Pool, error) {
	return OpenConfig(ctx, Config{URL: url})
}

// OpenConfig opens a pool with optional failure telemetry.
func OpenConfig(ctx context.Context, cfg Config) (*Pool, error) {
	if strings.TrimSpace(cfg.URL) == "" {
		return nil, fmt.Errorf("postgresql: a connection URL is required")
	}
	config, err := connectionConfig(cfg.URL)
	if err != nil {
		return nil, fmt.Errorf("postgresql: invalid connection configuration")
	}
	if cfg.MaxConnections < 0 {
		return nil, errors.New("postgresql: maximum connections cannot be negative")
	}
	if cfg.AcquireTimeout < 0 {
		return nil, errors.New("postgresql: acquisition timeout cannot be negative")
	}
	if cfg.MaxConnections > 0 {
		config.MaxConns = cfg.MaxConnections
	}
	if config.MinConns > config.MaxConns || config.MinIdleConns > config.MaxConns {
		return nil, errors.New("postgresql: minimum connections exceed maximum connections")
	}
	for key, value := range map[string]string{
		"statement_timeout":                   "30s",
		"idle_in_transaction_session_timeout": "60s",
	} {
		if _, ok := config.ConnConfig.RuntimeParams[key]; !ok {
			config.ConnConfig.RuntimeParams[key] = value
		}
	}
	if config.ConnConfig.ConnectTimeout == 0 {
		config.ConnConfig.ConnectTimeout = 5 * time.Second
	}
	native, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		return nil, err
	}
	pool := &Pool{pool: native, acquireTimeout: cfg.AcquireTimeout, lastSimpleQueryResult: cfg.LastSimpleQueryResult,
		int8AsString: cfg.Int8AsString, observe: cfg.ObserveFailure}
	if err = pool.Ping(ctx); err != nil {
		native.Close()
		return nil, &connectionFailure{cause: err}
	}
	return pool, nil
}

// DataStore returns a database-agnostic CRUD adapter over this pool.
func (p *Pool) DataStore() database.DataStore {
	return sqlstore.NewPostgreSQL(p, needsGeneratedID)
}

func needsGeneratedID(ctx context.Context, executor database.Executor, table string) (bool, error) {
	// Use the same search path and transaction snapshot as the subsequent INSERT.
	rows, err := executor.Query(ctx, `SELECT 1 FROM pg_catalog.pg_attribute
		WHERE attrelid = pg_catalog.to_regclass(pg_catalog.quote_ident($1)) AND attname = 'id'
		AND NOT attisdropped AND NOT atthasdef AND attidentity = '' AND attgenerated = ''
		AND atttypid IN ('text'::regtype, 'varchar'::regtype, 'uuid'::regtype)`, table)
	return len(rows.Values) > 0, err
}

// Ping verifies database availability.
func (p *Pool) Ping(ctx context.Context) error {
	if p.leaseClosed() {
		return ErrPoolClosed
	}
	if transaction.PoolInContext(ctx, p) {
		return database.ErrTransactionContext
	}
	acquire, cancel := p.acquireContext(ctx)
	defer cancel()
	err := p.pool.Ping(acquire)
	p.record("ping", err)
	return err
}

// Close waits for in-flight connections to return and releases the pool.
func (p *Pool) Close() error {
	if p.lease != nil {
		return p.lease.close()
	}
	p.pool.Close()
	return nil
}

// Exec executes a parameterized statement and returns the affected row count.
func (p *Pool) Exec(ctx context.Context, statement string, args ...any) (int64, error) {
	if p.leaseClosed() {
		return 0, ErrPoolClosed
	}
	if transaction.PoolInContext(ctx, p) {
		return 0, database.ErrTransactionContext
	}
	conn, release, err := p.statementConnection(ctx, "exec")
	if err != nil {
		return 0, err
	}
	defer release()
	return conn.Exec(ctx, statement, args...)
}

// Query executes a parameterized query and materializes its results.
func (p *Pool) Query(ctx context.Context, statement string, args ...any) (database.Rows, error) {
	if p.leaseClosed() {
		return database.Rows{}, ErrPoolClosed
	}
	if transaction.PoolInContext(ctx, p) {
		return database.Rows{}, database.ErrTransactionContext
	}
	conn, release, err := p.statementConnection(ctx, "query")
	if err != nil {
		return database.Rows{}, err
	}
	defer release()
	return conn.Query(ctx, statement, args...)
}

func (p *Pool) acquireContext(ctx context.Context) (context.Context, context.CancelFunc) {
	if p.acquireTimeout <= 0 {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, p.acquireTimeout)
}

func (p *Pool) statementConnection(ctx context.Context, operation string) (executor, func(), error) {
	if p.acquireTimeout == 0 && !p.lastSimpleQueryResult {
		return executor{p.pool, p}, func() {}, nil
	}
	acquire, cancel := p.acquireContext(ctx)
	defer cancel()
	conn, err := p.pool.Acquire(acquire)
	if err != nil {
		p.record(operation, err)
		return executor{}, nil, err
	}
	return executor{conn, p}, conn.Release, nil
}

// Connect acquires a dedicated connection until the caller closes it.
func (p *Pool) Connect(ctx context.Context) (database.Connection, error) {
	if p.leaseClosed() {
		return nil, ErrPoolClosed
	}
	if transaction.PoolInContext(ctx, p) {
		return nil, database.ErrTransactionContext
	}
	acquire, cancel := p.acquireContext(ctx)
	defer cancel()
	conn, err := p.pool.Acquire(acquire)
	if err != nil {
		p.record("connect", err)
		return nil, err
	}
	return &connection{executor: executor{conn, p}, conn: conn}, nil
}

// Begin starts a transaction. The caller must commit, roll back or close it.
func (p *Pool) Begin(ctx context.Context) (database.Transaction, error) {
	if p.leaseClosed() {
		return nil, ErrPoolClosed
	}
	if transaction.PoolInContext(ctx, p) {
		return nil, database.ErrNestedTransaction
	}
	acquire, cancel := p.acquireContext(ctx)
	defer cancel()
	tx, err := p.pool.Begin(acquire)
	if err != nil {
		p.record("begin", err)
		return nil, err
	}
	handle := &txHandle{executor: executor{tx, p}, tx: tx}
	handle.mu.Lock()
	handle.stop = context.AfterFunc(ctx, func() {
		// Close reports rollback failures through the bond observer.
		_ = handle.Close()
	})
	handle.mu.Unlock()
	return handle, nil
}

// WithinTransaction commits fn on success and rolls back on failure or panic.
func (p *Pool) WithinTransaction(ctx context.Context, fn func(context.Context, database.Transaction) error) error {
	return transaction.Within(ctx, p, fn)
}

func (tx *txHandle) LockKey(ctx context.Context, key string) (bool, error) {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, key)
	return true, err
}

func (p *Pool) record(operation string, err error) {
	if p.observe == nil || err == nil {
		return
	}
	code := "error"
	var pgError *pgconn.PgError
	switch {
	case errors.As(err, &pgError):
		code = pgError.SQLState()
	case errors.Is(err, pgx.ErrTxCommitRollback):
		code = "commit_rollback"
	case errors.Is(err, context.Canceled):
		code = "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		code = "deadline"
	}
	p.observe(database.Failure{Bond: "database-postgresql", Operation: operation, Code: code})
}

type pgExecutor interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

type executor struct {
	pg pgExecutor
	p  *Pool
}

func (e executor) Exec(ctx context.Context, statement string, args ...any) (int64, error) {
	err := transaction.CheckSQL(statement)
	if err != nil {
		e.p.record("exec", err)
		return 0, err
	}
	result, err := e.pg.Exec(ctx, statement, args...)
	e.p.record("exec", err)
	return result.RowsAffected(), normalizeError(err)
}

func (e executor) Query(ctx context.Context, statement string, args ...any) (result database.Rows, err error) {
	defer func() { e.p.record("query", err) }()
	if err = transaction.CheckSQL(statement); err != nil {
		return result, err
	}
	if e.p.lastSimpleQueryResult && len(args) == 0 {
		return e.lastQueryResult(ctx, statement)
	}
	rows, err := e.pg.Query(ctx, statement, args...)
	if err != nil {
		return result, normalizeError(err)
	}
	return e.p.collectRows(rows)
}

func (e executor) lastQueryResult(ctx context.Context, statement string) (database.Rows, error) {
	dedicated, ok := e.pg.(interface{ Conn() *pgx.Conn })
	if !ok {
		return database.Rows{}, errors.New("postgresql: reading a sequence of results requires a dedicated connection")
	}
	conn := dedicated.Conn()
	results := conn.PgConn().Exec(ctx, statement)
	defer results.Close()
	last := database.Rows{Fields: []database.Field{}, Values: [][]any{}}
	for results.NextResult() {
		rows := pgx.RowsFromResultReader(conn.TypeMap(), results.ResultReader())
		var err error
		last, err = e.p.collectRows(rows)
		if err != nil {
			return database.Rows{}, err
		}
	}
	if err := results.Close(); err != nil {
		return database.Rows{}, normalizeError(err)
	}
	return last, nil
}

func (p *Pool) collectRows(rows pgx.Rows) (result database.Rows, err error) {
	defer rows.Close()
	fields := rows.FieldDescriptions()
	result.Fields = make([]database.Field, len(fields))
	result.Values = make([][]any, 0)
	for i, field := range fields {
		result.Fields[i] = database.Field{Name: field.Name, DataTypeID: field.DataTypeOID}
	}
	for rows.Next() {
		values, err := rows.Values()
		if err != nil {
			return database.Rows{}, err
		}
		if p.int8AsString || len(p.columnDecoders) != 0 {
			for i, field := range fields {
				if values[i] == nil {
					continue
				}
				if decoder := p.columnDecoders[field.DataTypeOID]; decoder != nil {
					decoded, err := decoder(values[i])
					if err != nil {
						return database.Rows{}, fmt.Errorf("postgresql: could not decode column type %d", field.DataTypeOID)
					}
					values[i] = decoded
				} else if p.int8AsString && field.DataTypeOID == pgtype.Int8OID {
					if number, ok := values[i].(int64); ok {
						values[i] = strconv.FormatInt(number, 10)
					}
				}
			}
		}
		result.Values = append(result.Values, values)
	}
	if err = rows.Err(); err != nil {
		return database.Rows{}, normalizeError(err)
	}
	return result, nil
}

func normalizeError(err error) error {
	var native *pgconn.PgError
	if errors.As(err, &native) && native.Code == "23505" {
		return &database.UniqueViolation{Constraint: native.ConstraintName, Cause: err}
	}
	return err
}

type connection struct {
	executor
	conn *pgxpool.Conn
	mu   sync.Mutex
}

func (c *connection) Exec(ctx context.Context, statement string, args ...any) (int64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return 0, errors.New("postgresql: connection is closed")
	}
	return c.executor.Exec(ctx, statement, args...)
}

func (c *connection) Query(ctx context.Context, statement string, args ...any) (database.Rows, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return database.Rows{}, errors.New("postgresql: connection is closed")
	}
	return c.executor.Query(ctx, statement, args...)
}

func (c *connection) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn != nil {
		c.conn.Release()
		c.conn = nil
	}
	return nil
}

type txHandle struct {
	executor
	tx   pgx.Tx
	mu   sync.Mutex
	stop func() bool
}

func (t *txHandle) TableColumns(ctx context.Context, table string) ([]string, error) {
	rows, err := t.Query(ctx, `SELECT "column_name" FROM "information_schema"."columns"
		WHERE "table_schema" = current_schema() AND "table_name" = $1 ORDER BY "ordinal_position"`, table)
	if err != nil {
		return nil, err
	}
	columns := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		if name, ok := row[0].(string); ok {
			columns = append(columns, name)
		}
	}
	return columns, nil
}

func (t *txHandle) Exec(ctx context.Context, statement string, args ...any) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.tx == nil {
		return 0, database.ErrTransactionFinished
	}
	return t.executor.Exec(ctx, statement, args...)
}

func (t *txHandle) Query(ctx context.Context, statement string, args ...any) (database.Rows, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.tx == nil {
		return database.Rows{}, database.ErrTransactionFinished
	}
	return t.executor.Query(ctx, statement, args...)
}

func (t *txHandle) Commit(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return errors.Join(err, t.Close())
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.tx == nil {
		return database.ErrTransactionFinished
	}
	t.stop()
	err := t.tx.Commit(ctx)
	t.tx = nil
	t.p.record("commit", err)
	return err
}

func (t *txHandle) Rollback(_ context.Context) error { return t.Close() }

func (t *txHandle) Close() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.tx == nil {
		return nil
	}
	t.stop()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := t.tx.Rollback(ctx)
	t.tx = nil
	t.p.record("rollback", err)
	return err
}
