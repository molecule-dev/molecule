// Package sqlite implements the database pool contract using embedded SQLite.
package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/ncruces/go-sqlite3"
	"github.com/ncruces/go-sqlite3/driver"
	"github.com/ncruces/go-sqlite3/ext/fts5"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlstore"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
)

const busyTimeout = 5 * time.Second

// Config configures a file or private in-memory database.
type Config struct {
	Path               string
	DisableWAL         bool
	DisableForeignKeys bool
	ObserveFailure     database.Observer
}

// Pool owns the SQLite connection. A single physical connection serializes
// writes and keeps transaction state and in-memory databases isolated.
type Pool struct {
	db                 *sql.DB
	disableForeignKeys bool
	observe            database.Observer
}

var (
	_ database.Pool          = (*Pool)(nil)
	_ database.Stores        = (*Pool)(nil)
	_ database.TimeBucketSQL = (*Pool)(nil)
)

// Open opens and validates a SQLite database.
func Open(ctx context.Context, path string) (database.Pool, error) {
	return OpenConfig(ctx, Config{Path: path})
}

// OpenConfig opens a pool with optional failure telemetry.
func OpenConfig(ctx context.Context, cfg Config) (*Pool, error) {
	dsn, err := dataSource(cfg)
	if err != nil {
		return nil, err
	}
	db, err := driver.Open(dsn, fts5.Register)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	pool := &Pool{db: db, disableForeignKeys: cfg.DisableForeignKeys, observe: cfg.ObserveFailure}
	if cfg.Path != ":memory:" && !cfg.DisableWAL {
		if err := enableWAL(ctx, db); err != nil {
			pool.record("journal_mode", err)
			return nil, errors.Join(err, db.Close())
		}
	}
	if err = pool.Ping(ctx); err != nil {
		return nil, errors.Join(err, db.Close())
	}
	return pool, nil
}

func dataSource(cfg Config) (string, error) {
	path := cfg.Path
	if strings.TrimSpace(path) == "" {
		return "", fmt.Errorf("sqlite: a database path is required")
	}
	args := url.Values{
		"_pragma": {"busy_timeout(" + strconv.FormatInt(busyTimeout.Milliseconds(), 10) + ")"},
		"_txlock": {"immediate"},
	}
	if cfg.DisableForeignKeys {
		args.Add("_pragma", "foreign_keys(0)")
	} else {
		args.Add("_pragma", "foreign_keys(1)")
	}
	if path == ":memory:" {
		return "file::memory:?" + args.Encode(), nil
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	return (&url.URL{Scheme: "file", Path: filepath.ToSlash(absolute), RawQuery: args.Encode()}).String(), nil
}

// The journal mode persists in the database. Set it once at open time so a
// WAL lock-upgrade conflict can be retried with the caller's context.
func enableWAL(ctx context.Context, db *sql.DB) error {
	ctx, cancel := context.WithTimeout(ctx, busyTimeout)
	defer cancel()
	delay := 10 * time.Millisecond
	for {
		var mode string
		err := db.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&mode)
		if err == nil && !strings.EqualFold(mode, "wal") {
			err = db.QueryRowContext(ctx, "PRAGMA journal_mode = WAL").Scan(&mode)
		}
		if ctx.Err() != nil {
			return errors.Join(ctx.Err(), err)
		}
		if err == nil {
			if !strings.EqualFold(mode, "wal") {
				return errors.New("sqlite: could not enable WAL journal mode")
			}
			return nil
		}
		if !errors.Is(err, sqlite3.BUSY) && !errors.Is(err, sqlite3.LOCKED) {
			return err
		}
		timer := time.NewTimer(delay + rand.N(delay))
		select {
		case <-ctx.Done():
			timer.Stop()
			return errors.Join(ctx.Err(), err)
		case <-timer.C:
			delay = min(delay*2, 200*time.Millisecond)
		}
	}
}

// DataStore returns a database-agnostic CRUD adapter over this pool.
func (p *Pool) DataStore() database.DataStore {
	return sqlstore.NewWithGeneratedIDs(p, " LIMIT -1", needsGeneratedID)
}

func needsGeneratedID(ctx context.Context, executor database.Executor, table string) (bool, error) {
	// Inspect through the current executor so transactional DDL cannot leave stale metadata.
	rows, err := executor.Query(ctx, `SELECT 1 FROM pragma_table_xinfo($1)
		WHERE name = 'id' AND hidden = 0 AND dflt_value IS NULL
		AND (upper(trim(type)) IN ('TEXT', 'UUID', 'VARCHAR') OR upper(trim(type)) LIKE 'VARCHAR(%')`, table)
	return len(rows.Values) > 0, err
}

// TimestampExpression normalizes SQLite timestamps, whose textual fractional
// fields may have unequal widths even when stored in RFC 3339 format.
func (p *Pool) TimestampExpression(column string) string { return "julianday(" + column + ")" }

func (p *Pool) TimeBucketExpression(column string, widthSeconds int) string {
	epoch := "CAST(strftime('%s', " + column + ") AS INTEGER)"
	width := strconv.Itoa(widthSeconds)
	return "strftime('%Y-%m-%dT%H:%M:%fZ', (" + epoch + " - ((" + epoch + " % " + width + " + " + width + ") % " + width + ")), 'unixepoch')"
}

func (*Pool) CalendarBucketExpression(column, interval string) (string, error) {
	const suffix = ` || 'T00:00:00.000Z'`
	switch interval {
	case "hour":
		return "strftime('%Y-%m-%dT%H:00:00.000Z', " + column + ")", nil
	case "day":
		return "date(" + column + ")" + suffix, nil
	case "week":
		return "date(" + column + ", '-6 days', 'weekday 1')" + suffix, nil
	case "month":
		return "date(" + column + ", 'start of month')" + suffix, nil
	case "year":
		return "date(" + column + ", 'start of year')" + suffix, nil
	default:
		return "", errors.New("database: unsupported calendar interval")
	}
}

// ForUpdateClause is empty because the pool reserves the write lock at BEGIN.
func (*Pool) ForUpdateClause() string { return "" }

// Ping verifies database availability.
func (p *Pool) Ping(ctx context.Context) error {
	if transaction.PoolInContext(ctx, p) {
		return database.ErrTransactionContext
	}
	err := p.db.PingContext(ctx)
	p.record("ping", err)
	return err
}

// Close releases the database.
func (p *Pool) Close() error { return p.db.Close() }

// Exec executes a parameterized statement and returns the affected row count.
func (p *Pool) Exec(ctx context.Context, statement string, args ...any) (int64, error) {
	if transaction.PoolInContext(ctx, p) {
		return 0, database.ErrTransactionContext
	}
	return executor{p.db, p}.Exec(ctx, statement, args...)
}

// Query executes a parameterized query and materializes its results.
func (p *Pool) Query(ctx context.Context, statement string, args ...any) (database.Rows, error) {
	if transaction.PoolInContext(ctx, p) {
		return database.Rows{}, database.ErrTransactionContext
	}
	return executor{p.db, p}.Query(ctx, statement, args...)
}

// Connect acquires a dedicated connection until the caller closes it.
func (p *Pool) Connect(ctx context.Context) (database.Connection, error) {
	if transaction.PoolInContext(ctx, p) {
		return nil, database.ErrTransactionContext
	}
	conn, err := p.db.Conn(ctx)
	if err != nil {
		p.record("connect", err)
		return nil, err
	}
	return &connection{executor{conn, p}, conn}, nil
}

// Begin starts a transaction. The caller must commit, roll back or close it.
func (p *Pool) Begin(ctx context.Context) (database.Transaction, error) {
	if transaction.PoolInContext(ctx, p) {
		return nil, database.ErrNestedTransaction
	}
	tx, err := p.db.BeginTx(ctx, nil)
	if err != nil {
		p.record("begin", err)
		return nil, err
	}
	return &txHandle{executor{tx, p}, tx}, nil
}

// WithinTransaction commits fn on success and rolls back on failure or panic.
func (p *Pool) WithinTransaction(ctx context.Context, fn func(context.Context, database.Transaction) error) error {
	return transaction.Within(ctx, p, fn)
}

func (p *Pool) record(operation string, err error) {
	if p.observe == nil || err == nil {
		return
	}
	code := "error"
	var sqliteError *sqlite3.Error
	switch {
	case errors.As(err, &sqliteError):
		code = strconv.FormatUint(uint64(sqliteError.ExtendedCode()), 10)
	case errors.Is(err, ErrBind):
		code = "binding"
	case errors.Is(err, context.Canceled):
		code = "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		code = "deadline"
	}
	p.observe(database.Failure{Bond: "database-sqlite", Operation: operation, Code: code})
}

type sqlExecutor interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

type executor struct {
	sql sqlExecutor
	p   *Pool
}

func (e executor) Exec(ctx context.Context, statement string, args ...any) (affected int64, err error) {
	defer func() { e.p.record("exec", err) }()
	if err = transaction.CheckSQL(statement); err != nil {
		return 0, err
	}
	statement, args, err = bind(statement, args)
	if err != nil {
		return 0, err
	}
	result, err := e.sql.ExecContext(ctx, statement, args...)
	if err != nil {
		return 0, transactionError(err)
	}
	return result.RowsAffected()
}

func (e executor) Query(ctx context.Context, statement string, args ...any) (result database.Rows, err error) {
	defer func() { e.p.record("query", err) }()
	if err = transaction.CheckSQL(statement); err != nil {
		return result, err
	}
	statement, args, err = bind(statement, args)
	if err != nil {
		return result, err
	}
	rows, err := e.sql.QueryContext(ctx, statement, args...)
	if err != nil {
		return result, transactionError(err)
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	columns, err := rows.ColumnTypes()
	if err != nil {
		return result, err
	}
	result.Fields = make([]database.Field, len(columns))
	result.Values = make([][]any, 0)
	for i, column := range columns {
		result.Fields[i].Name = column.Name()
	}
	for rows.Next() {
		values := make([]any, len(columns))
		targets := make([]any, len(columns))
		for i := range values {
			targets[i] = &values[i]
		}
		if err = rows.Scan(targets...); err != nil {
			return database.Rows{}, err
		}
		for i, column := range columns {
			values[i] = NormalizeValue(column.DatabaseTypeName(), values[i])
		}
		result.Values = append(result.Values, values)
	}
	if err = rows.Err(); err != nil {
		return database.Rows{}, transactionError(err)
	}
	return result, nil
}

func transactionError(err error) error {
	switch {
	case errors.Is(err, sql.ErrTxDone), errors.Is(err, sqlite3.ABORT_ROLLBACK):
		return errors.Join(database.ErrTransactionFinished, err)
	case errors.Is(err, sqlite3.CONSTRAINT_UNIQUE), errors.Is(err, sqlite3.CONSTRAINT_PRIMARYKEY):
		_, constraint, _ := strings.Cut(err.Error(), "UNIQUE constraint failed: ")
		return &database.UniqueViolation{Constraint: constraint, Cause: err}
	default:
		return err
	}
}

type connection struct {
	executor
	conn *sql.Conn
}

func (c *connection) Close() error {
	err := c.conn.Close()
	if errors.Is(err, sql.ErrConnDone) {
		return nil
	}
	return err
}

type txHandle struct {
	executor
	tx *sql.Tx
}

func (t *txHandle) TableColumns(ctx context.Context, table string) ([]string, error) {
	rows, err := t.Query(ctx, `SELECT "name" FROM pragma_table_info($1) ORDER BY "cid"`, table)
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

func (t *txHandle) Commit(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return errors.Join(err, t.Close())
	}
	err := transactionError(t.tx.Commit())
	t.p.record("commit", err)
	return err
}

func (t *txHandle) Rollback(_ context.Context) error { return t.Close() }

func (t *txHandle) Close() error {
	err := t.tx.Rollback()
	if errors.Is(err, sql.ErrTxDone) {
		return nil
	}
	t.p.record("rollback", err)
	return err
}
