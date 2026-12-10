package duckdb

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math/big"
	"strconv"
	"strings"
	"sync"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
)

const maxSafeInteger = 1<<53 - 1

type sqlExecutor interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

type executor struct {
	sql  sqlExecutor
	pool *Pool
}

// ErrBoundStatements prevents a preceding statement from writing before binding fails.
var ErrBoundStatements = errors.New("duckdb: bind parameters to a single statement")

func checkStatement(statement string, params []any) error {
	if err := transaction.CheckSQL(statement); err != nil {
		return err
	}
	if len(params) == 0 {
		return nil
	}
	first := true
	for range sqlcode.Statements(statement) {
		if !first {
			return ErrBoundStatements
		}
		first = false
	}
	return nil
}

func (e executor) Exec(ctx context.Context, statement string, params ...any) (int64, error) {
	if err := checkStatement(statement, params); err != nil {
		return 0, err
	}
	result, err := e.sql.ExecContext(ctx, statement, params...)
	if err != nil {
		err = normalizeError(ctx, err)
		e.pool.record("exec", err)
		return 0, err
	}
	affected, err := result.RowsAffected()
	return affected, normalizeError(ctx, err)
}

func (e executor) Query(ctx context.Context, statement string, params ...any) (result database.Rows, err error) {
	if err := checkStatement(statement, params); err != nil {
		return database.Rows{}, err
	}
	rows, err := e.sql.QueryContext(ctx, statement, params...)
	if err != nil {
		err = normalizeError(ctx, err)
		e.pool.record("query", err)
		return database.Rows{}, err
	}
	defer func() { err = errors.Join(err, normalizeError(ctx, rows.Close())) }()
	columns, err := rows.Columns()
	if err != nil {
		return database.Rows{}, normalizeError(ctx, err)
	}
	result = database.Rows{Fields: make([]database.Field, len(columns)), Values: make([][]any, 0)}
	for i, name := range columns {
		result.Fields[i].Name = name
	}
	types, err := rows.ColumnTypes()
	if err != nil {
		return database.Rows{}, normalizeError(ctx, err)
	}
	for rows.Next() {
		values := make([]any, len(columns))
		targets := make([]any, len(columns))
		for i := range values {
			targets[i] = &values[i]
		}
		if err := rows.Scan(targets...); err != nil {
			return database.Rows{}, normalizeError(ctx, err)
		}
		for i, value := range values {
			values[i] = normalizeValue(value, types[i].DatabaseTypeName())
		}
		result.Values = append(result.Values, values)
	}
	err = normalizeError(ctx, rows.Err())
	e.pool.record("query", err)
	return result, err
}

func normalizeValue(value any, kind string) any {
	if kind == "JSON" && value != nil {
		switch input := value.(type) {
		case string:
			return input
		case []byte:
			return string(input)
		default:
			if encoded, err := json.Marshal(input); err == nil {
				return string(encoded)
			}
		}
	}
	switch number := value.(type) {
	case *big.Int:
		if number.IsInt64() {
			return normalizeValue(number.Int64(), kind)
		}
		return number.String()
	case int64:
		if number > maxSafeInteger || number < -maxSafeInteger {
			return strconv.FormatInt(number, 10)
		}
	case uint64:
		if number > maxSafeInteger {
			return strconv.FormatUint(number, 10)
		}
		return int64(number)
	}
	return value
}

func normalizeError(ctx context.Context, err error) error {
	switch {
	case err == nil:
		return nil
	case ctx.Err() != nil:
		return ctx.Err()
	case errors.Is(err, sql.ErrTxDone):
		return database.ErrTransactionFinished
	case errors.Is(err, sql.ErrConnDone):
		return ErrClosed
	case strings.Contains(err.Error(), "Duplicate key") || strings.Contains(err.Error(), "UNIQUE constraint failed"):
		return &database.UniqueViolation{}
	default:
		return ErrQuery
	}
}

func (p *Pool) record(operation string, err error) {
	if p.observe == nil || err == nil {
		return
	}
	code := "query"
	var unique *database.UniqueViolation
	switch {
	case errors.As(err, &unique):
		code = "unique"
	case errors.Is(err, context.Canceled):
		code = "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		code = "deadline"
	}
	p.observe(database.Failure{Bond: "database-duckdb", Operation: operation, Code: code})
}

type connection struct {
	executor
	conn *sql.Conn
}

func (c *connection) Close() error {
	if err := c.conn.Close(); err != nil && !errors.Is(err, sql.ErrConnDone) {
		return ErrQuery
	}
	return nil
}

type txHandle struct {
	executor
	conn *sql.Conn
	tx   *sql.Tx
	mu   sync.Mutex
	done bool
}

func (t *txHandle) TableColumns(ctx context.Context, table string) ([]string, error) {
	return tableColumns(ctx, t, table)
}

func tableColumns(ctx context.Context, sql database.Executor, table string) ([]string, error) {
	rows, err := sql.Query(ctx, "SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_catalog=current_database() AND table_name=$1 ORDER BY ordinal_position", table)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 1 {
			return nil, ErrQuery
		}
		column, ok := row[0].(string)
		if !ok || column == "" {
			return nil, ErrQuery
		}
		out = append(out, column)
	}
	return out, nil
}

func (t *txHandle) Commit(ctx context.Context) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.done {
		return database.ErrTransactionFinished
	}
	t.done = true
	defer t.conn.Close()
	if err := ctx.Err(); err != nil {
		_ = t.tx.Rollback()
		return err
	}
	err := normalizeError(ctx, t.tx.Commit())
	t.pool.record("commit", err)
	return err
}

func (t *txHandle) Rollback(context.Context) error { return t.Close() }

func (t *txHandle) Close() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.done {
		return nil
	}
	t.done = true
	defer t.conn.Close()
	if err := t.tx.Rollback(); err != nil && !errors.Is(err, sql.ErrTxDone) {
		t.pool.record("rollback", ErrQuery)
		return ErrQuery
	}
	return nil
}
