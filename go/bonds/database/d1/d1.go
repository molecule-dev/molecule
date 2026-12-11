// Package d1 provides SQLite queries over a Cloudflare D1 binding.
package d1

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/ncruces/go-sqlite3"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlstore"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
)

var (
	ErrBinding = errors.New("d1: configure a database binding")
	ErrInput   = errors.New("d1: invalid statement or parameter")
	ErrRemote  = errors.New("d1: statement execution failed")
	ErrAtomic  = errors.New("d1: interactive transactions are unavailable; use an atomic batch")
)

var sqliteCode = regexp.MustCompile(`^SQLITE_[A-Z0-9_]{1,60}$`)

type bindingError struct{ cause error }

func (e *bindingError) Error() string        { return ErrRemote.Error() }
func (e *bindingError) Unwrap() error        { return e.cause }
func (e *bindingError) Is(target error) bool { return target == ErrRemote }

type Statement struct {
	SQL    string `json:"sql"`
	Params []any  `json:"params"`
}

type Result struct {
	Rows    database.Rows
	Changes int64
}

// Binding is the per-invocation D1 query capability supplied by the application.
type Binding interface {
	Execute(context.Context, Statement) (Result, error)
}

// BatchBinding executes every statement as one remote atomic operation.
type BatchBinding interface {
	ExecuteBatch(context.Context, []Statement) ([]Result, error)
}

type Config struct {
	Binding        Binding
	ObserveFailure database.Observer
}

type Pool struct {
	binding Binding
	observe database.Observer
}

var (
	_ database.Pool            = (*Pool)(nil)
	_ database.Stores          = (*Pool)(nil)
	_ database.SchemaInspector = (*Pool)(nil)
)

func New(config Config) (*Pool, error) {
	if config.Binding == nil {
		return nil, ErrBinding
	}
	return &Pool{binding: config.Binding, observe: config.ObserveFailure}, nil
}

// DataStore exposes the shared SQLite CRUD contract. A D1 store has no interactive transaction capability.
func (p *Pool) DataStore() database.DataStore {
	return struct{ database.DataStore }{DataStore: sqlstore.New(p, " LIMIT -1")}
}

// SQLCapabilities describes D1 schema features for migration preflight. Apply
// D1 migrations out of band through Wrangler or the Cloudflare deployment flow.
func (*Pool) SQLCapabilities() database.SQLCapabilities {
	return database.SQLCapabilities{
		database.ForeignKeyAction:   {Support: database.SQLNative, Note: "D1 enforces SQLite foreign-key actions without a provider pragma."},
		database.PartialIndex:       {Support: database.SQLNative, Note: "D1 supports SQLite partial indexes."},
		database.UniquePartialIndex: {Support: database.SQLNative, Note: "D1 enforces uniqueness only on rows matching the index predicate."},
	}
}

func (*Pool) TimestampExpression(column string) string { return "julianday(" + column + ")" }

func (p *Pool) TableColumns(ctx context.Context, table string) ([]string, error) {
	rows, err := p.Query(ctx, "SELECT name FROM pragma_table_info($1) ORDER BY cid", table)
	if err != nil {
		return nil, err
	}
	result := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 1 {
			return nil, ErrRemote
		}
		name, ok := row[0].(string)
		if !ok || name == "" {
			return nil, ErrRemote
		}
		result = append(result, name)
	}
	return result, nil
}

func (p *Pool) Ping(ctx context.Context) error {
	_, err := p.Query(ctx, "SELECT 1")
	return err
}

func (*Pool) Close() error { return nil }

func (p *Pool) Connect(ctx context.Context) (database.Connection, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return struct {
		database.Executor
		closer
	}{Executor: p}, nil
}

type closer struct{}

func (closer) Close() error { return nil }

func (*Pool) Begin(ctx context.Context) (database.Transaction, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return nil, ErrAtomic
}

func (p *Pool) Query(ctx context.Context, sql string, params ...any) (database.Rows, error) {
	result, err := p.run(ctx, sql, params, "query")
	return result.Rows, err
}

func (p *Pool) Exec(ctx context.Context, sql string, params ...any) (int64, error) {
	result, err := p.run(ctx, sql, params, "exec")
	return result.Changes, err
}

func prepare(sql string, values []any) (Statement, error) {
	if strings.TrimSpace(sql) == "" || len(sql) > 1<<20 || strings.ContainsRune(sql, 0) {
		return Statement{}, ErrInput
	}
	if err := transaction.CheckSQL(sql); err != nil {
		return Statement{}, err
	}
	sql, values, err := sqlcode.BindSQLiteParameters(sql, values, true)
	if err != nil {
		return Statement{}, err
	}
	converted := make([]any, len(values))
	for i, value := range values {
		switch input := value.(type) {
		case nil, string, []byte:
			converted[i] = input
		case bool:
			if input {
				converted[i] = 1
			} else {
				converted[i] = 0
			}
		case int, int8, int16, int32, int64, uint, uint8, uint16, uint32:
			converted[i] = value
		case uint64:
			if input > math.MaxInt64 {
				return Statement{}, ErrInput
			}
			converted[i] = input
		case float64:
			if math.IsInf(input, 0) || math.IsNaN(input) {
				return Statement{}, ErrInput
			}
			converted[i] = input
		case float32:
			if math.IsInf(float64(input), 0) || math.IsNaN(float64(input)) {
				return Statement{}, ErrInput
			}
			converted[i] = input
		case time.Time:
			converted[i] = input.UTC().Format(time.RFC3339Nano)
		default:
			encoded, err := json.Marshal(value)
			if err != nil {
				return Statement{}, ErrInput
			}
			converted[i] = string(encoded)
		}
	}
	return Statement{SQL: sql, Params: converted}, nil
}

func (p *Pool) run(ctx context.Context, sql string, params []any, operation string) (Result, error) {
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	request, err := prepare(sql, params)
	if err != nil {
		return Result{}, err
	}
	result, err := p.binding.Execute(ctx, request)
	if err != nil {
		return Result{}, p.failure(ctx, operation, err)
	}
	return result, nil
}

func (p *Pool) Batch(ctx context.Context, statements []Statement) ([]Result, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	backend, ok := p.binding.(BatchBinding)
	if !ok {
		return nil, ErrAtomic
	}
	if len(statements) == 0 || len(statements) > 100 {
		return nil, ErrInput
	}
	input := make([]Statement, len(statements))
	for i, statement := range statements {
		bound, err := prepare(statement.SQL, statement.Params)
		if err != nil {
			return nil, err
		}
		input[i] = bound
	}
	results, err := backend.ExecuteBatch(ctx, input)
	if err != nil {
		return nil, p.failure(ctx, "batch", err)
	}
	if len(results) != len(statements) {
		return nil, ErrRemote
	}
	return results, nil
}

func (p *Pool) failure(ctx context.Context, operation string, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	code := "D1Error"
	var coded interface{ SQLiteCode() string }
	var native *sqlite3.Error
	switch {
	case errors.As(err, &coded) && sqliteCode.MatchString(coded.SQLiteCode()):
		code = coded.SQLiteCode()
	case errors.As(err, &native):
		code = strconv.FormatUint(uint64(native.ExtendedCode()), 10)
	}
	if p.observe != nil {
		p.observe(database.Failure{Bond: "database-d1", Operation: operation, Code: code})
	}
	return &bindingError{cause: err}
}
