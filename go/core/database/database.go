// Package database defines the shared database bond contracts.
package database

import (
	"context"
	"errors"
)

// Category is the bond registry category for database pools.
const Category = "database"

// ErrNestedTransaction reports a transaction started from its own callback.
var ErrNestedTransaction = errors.New("database: nested transaction requires the current transaction")

// ErrTransactionFinished reports a query attempted on a closed or rolled-back transaction.
var ErrTransactionFinished = errors.New("database: transaction is finished")

// ErrTransactionContext reports calls made using the pool inside its transaction.
var ErrTransactionContext = errors.New("database: use the transaction supplied to the callback")

// ErrTransactionSQL reports SQL transaction control outside the typed API.
var ErrTransactionSQL = errors.New("database: use the transaction API for transaction control")

// Field describes a returned column. DataTypeID is zero when the driver has no
// native numeric identifier for the type.
type Field struct {
	Name       string
	DataTypeID uint32
}

// ColumnDecoder converts a non-NULL wire value after the database driver decodes it.
type ColumnDecoder func(value any) (any, error)

// Rows contains materialized query rows and ordered column metadata.
type Rows struct {
	Fields []Field
	Values [][]any
}

// Executor executes statements against a pool, connection, or transaction.
type Executor interface {
	Exec(ctx context.Context, statement string, args ...any) (int64, error)
	Query(ctx context.Context, statement string, args ...any) (Rows, error)
}

// Connection owns a checkout until Close returns it to its pool.
type Connection interface {
	Executor
	Close() error
}

// Transaction owns a transaction until Commit, Rollback, or Close.
// Closing an unfinished transaction rolls it back.
type Transaction interface {
	Executor
	Commit(context.Context) error
	Rollback(context.Context) error
	Close() error
}

// SchemaInspector reads column names without preparing a query whose result
// shape changes when a migration adds or removes columns.
type SchemaInspector interface {
	TableColumns(ctx context.Context, table string) ([]string, error)
}

// StartupSchema applies the application's repeatable schema statements on bonds
// whose DDL cannot run inside an application transaction.
type StartupSchema interface {
	ApplyStartupSchema(context.Context, []string) error
}

// IndexedTextSQL supplies a case-sensitive type for text keys on bonds that
// require a maximum byte length for indexed values.
type IndexedTextSQL interface {
	IndexedTextType(maxBytes int) string
}

// Pool owns database connections. Parameters use PostgreSQL-style $N
// placeholders. Implementations may additionally support native binding.
type Pool interface {
	Executor
	Ping(context.Context) error
	Connect(context.Context) (Connection, error)
	Begin(context.Context) (Transaction, error)
	Close() error
}

// TimestampSQL is an optional SQL bond capability for chronologically comparing
// timestamps stored as text. It accepts a validated SQL column or placeholder.
type TimestampSQL interface {
	TimestampExpression(column string) string
}

// TimeBucketSQL implements fixed-width UTC buckets with the Unix epoch as origin.
// The column must be a trusted SQL expression and widthSeconds must be positive.
type TimeBucketSQL interface {
	TimeBucketExpression(column string, widthSeconds int) string
}

// CalendarBucketSQL builds a UTC calendar bucket using a trusted SQL column.
// Supported intervals are hour, day, week (Monday), month and year.
type CalendarBucketSQL interface {
	CalendarBucketExpression(column, interval string) (string, error)
}

// RowLockSQL supplies the clause for reading a row under a write lock inside
// the current transaction. Pools that reserve writes when the transaction
// begins, such as SQLite with BEGIN IMMEDIATE, may return an empty clause.
type RowLockSQL interface {
	ForUpdateClause() string
}

// UUIDDefaultSQL supplies a trusted expression for database-generated UUIDs
// on tables also written by clients that leave the id column to the database.
type UUIDDefaultSQL interface {
	UUIDDefaultExpression() string
}

// TimestampExpression preserves native timestamp comparisons when the SQL bond
// does not require normalization.
func TimestampExpression(bond any, column string) string {
	if dialect, ok := bond.(TimestampSQL); ok {
		return dialect.TimestampExpression(column)
	}
	return column
}

// Failure is the safe telemetry envelope. It contains neither statements nor
// values, and classifies an error without its potentially sensitive message.
type Failure struct {
	Bond      string
	Operation string
	Code      string
}

// Observer receives sanitized operation failures. Calls may be concurrent.
type Observer func(Failure)

// UniqueViolation exposes normalized uniqueness metadata and preserves the
// native cause for code that explicitly handles driver diagnostics.
type UniqueViolation struct {
	Constraint string
	Cause      error
}

func (e *UniqueViolation) Error() string { return "database: unique constraint violation" }
func (e *UniqueViolation) Unwrap() error { return e.Cause }
