package testkit

import (
	"context"
	"errors"
	"slices"
	"sync"
	"sync/atomic"

	"github.com/molecule-dev/molecule/go/core/database"
)

var ErrDatabaseClosed = errors.New("test database: pool closed")

type Statement struct {
	Operation string
	SQL       string
	Args      []any
}

type QueryResult struct {
	Rows     database.Rows
	Affected int64
	Err      error
}

// Database serves scripted responses to queries on the pool and its checkouts.
type Database struct {
	mu            sync.Mutex
	statements    []Statement
	defaultResult QueryResult
	once          []QueryResult
	closed        bool
}

var _ database.Pool = (*Database)(nil)

func cloneRows(rows database.Rows) database.Rows {
	rows.Fields = slices.Clone(rows.Fields)
	rows.Values = slices.Clone(rows.Values)
	for i := range rows.Values {
		rows.Values[i] = slices.Clone(rows.Values[i])
	}
	return rows
}

func (d *Database) SetResult(result QueryResult) {
	d.mu.Lock()
	defer d.mu.Unlock()
	result.Rows = cloneRows(result.Rows)
	d.defaultResult = result
}

func (d *Database) SetResultOnce(result QueryResult) {
	d.mu.Lock()
	defer d.mu.Unlock()
	result.Rows = cloneRows(result.Rows)
	d.once = append(d.once, result)
}

func (d *Database) Statements() []Statement {
	d.mu.Lock()
	defer d.mu.Unlock()
	values := slices.Clone(d.statements)
	for i := range values {
		values[i].Args = slices.Clone(values[i].Args)
	}
	return values
}

func (d *Database) Reset() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.statements, d.once = nil, nil
	d.defaultResult = QueryResult{}
}

func (d *Database) next(ctx context.Context, operation, sql string, args []any) QueryResult {
	d.mu.Lock()
	defer d.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return QueryResult{Err: err}
	}
	if d.closed {
		return QueryResult{Err: ErrDatabaseClosed}
	}
	d.statements = append(d.statements, Statement{operation, sql, slices.Clone(args)})
	result := d.defaultResult
	if len(d.once) > 0 {
		result = d.once[0]
		d.once[0] = QueryResult{}
		d.once = d.once[1:]
	}
	result.Rows = cloneRows(result.Rows)
	return result
}

func (d *Database) Query(ctx context.Context, sql string, args ...any) (database.Rows, error) {
	result := d.next(ctx, "query", sql, args)
	return result.Rows, result.Err
}

func (d *Database) Exec(ctx context.Context, sql string, args ...any) (int64, error) {
	result := d.next(ctx, "exec", sql, args)
	return result.Affected, result.Err
}

func (d *Database) Ping(ctx context.Context) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return ErrDatabaseClosed
	}
	return ctx.Err()
}

type checkout struct {
	pool *Database
	done atomic.Bool
}

func (c *checkout) Close() error { c.done.Store(true); return nil }
func (c *checkout) Query(ctx context.Context, sql string, args ...any) (database.Rows, error) {
	if c.done.Load() {
		return database.Rows{}, database.ErrTransactionFinished
	}
	return c.pool.Query(ctx, sql, args...)
}
func (c *checkout) Exec(ctx context.Context, sql string, args ...any) (int64, error) {
	if c.done.Load() {
		return 0, database.ErrTransactionFinished
	}
	return c.pool.Exec(ctx, sql, args...)
}

type transaction struct{ *checkout }

func (t transaction) Commit(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if t.done.Swap(true) {
		return database.ErrTransactionFinished
	}
	return nil
}
func (t transaction) Rollback(context.Context) error { return t.Close() }

func (d *Database) Connect(ctx context.Context) (database.Connection, error) {
	if err := d.Ping(ctx); err != nil {
		return nil, err
	}
	return &checkout{pool: d}, nil
}
func (d *Database) Begin(ctx context.Context) (database.Transaction, error) {
	if err := d.Ping(ctx); err != nil {
		return nil, err
	}
	return transaction{&checkout{pool: d}}, nil
}
func (d *Database) Close() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.closed = true
	return nil
}
