package databaseremote

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
	"unicode"

	native "github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/ncruces/go-sqlite3"
)

func (db *handle) RunQuery(ctx context.Context, query string, params []any, options QueryOptions) (QueryResult, error) {
	if db.closed.Load() {
		return QueryResult{}, &Error{NotConnected}
	}
	if options.MaxRows < 0 || options.Timeout < 0 {
		return QueryResult{}, &Error{InvalidConfig}
	}
	if options.MaxRows == 0 {
		options.MaxRows = 1000
	}
	if options.Timeout == 0 {
		options.Timeout = defaultTimeout
	}
	verb := firstWord(query)
	reads := readsRows(verb)
	if verb == "" {
		return QueryResult{}, &Error{QueryFailed}
	}
	if db.readonly && !reads {
		return QueryResult{}, &Error{ReadOnly}
	}
	switch verb {
	case "BEGIN", "COMMIT", "END", "RELEASE", "ROLLBACK", "SAVEPOINT", "SET", "START", "USE":
		return QueryResult{}, &Error{QueryFailed}
	}
	ctx, cancel := context.WithTimeout(ctx, options.Timeout)
	defer cancel()
	start := time.Now()
	var runner interface {
		PrepareContext(context.Context, string) (*sql.Stmt, error)
	} = db.pool
	if db.readonly && db.engine != SQLite {
		tx, err := db.pool.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return QueryResult{}, db.queryError(ctx, err)
		}
		defer tx.Rollback()
		runner = tx
	}
	stmt, err := runner.PrepareContext(ctx, query)
	if err != nil {
		return QueryResult{}, db.queryError(ctx, err)
	}
	defer stmt.Close()
	result := QueryResult{Columns: []QueryColumn{}, Rows: []map[string]any{}}
	if reads {
		err = readRows(ctx, stmt, params, options.MaxRows, &result)
	} else {
		var affected sql.Result
		affected, err = stmt.ExecContext(ctx, params...)
		if err == nil {
			result.RowCount, err = affected.RowsAffected()
		}
	}
	if err != nil {
		return QueryResult{}, db.queryError(ctx, err)
	}
	result.ExecutionTimeMs = time.Since(start).Milliseconds()
	return result, nil
}

func readRows(ctx context.Context, stmt *sql.Stmt, params []any, max int, result *QueryResult) error {
	rows, err := stmt.QueryContext(ctx, params...)
	if err != nil {
		return err
	}
	defer rows.Close()
	columns, err := rows.ColumnTypes()
	if err != nil {
		return err
	}
	values, destinations := make([]any, len(columns)), make([]any, len(columns))
	for i, column := range columns {
		result.Columns = append(result.Columns, QueryColumn{column.Name(), column.DatabaseTypeName()})
		destinations[i] = &values[i]
	}
	for rows.Next() {
		if len(result.Rows) == max {
			result.Truncated = true
			break
		}
		if err := rows.Scan(destinations...); err != nil {
			return err
		}
		row := make(map[string]any, len(columns))
		for i, column := range columns {
			value := values[i]
			if data, ok := value.([]byte); ok {
				switch strings.ToUpper(column.DatabaseTypeName()) {
				case "BINARY", "VARBINARY", "BYTEA", "BLOB", "TINYBLOB", "MEDIUMBLOB", "LONGBLOB", "UNKNOWN", "":
				default:
					value = string(data)
				}
			}
			row[column.Name()] = value
		}
		result.Rows = append(result.Rows, row)
	}
	result.RowCount = int64(len(result.Rows))
	return rows.Err()
}

func (db *handle) queryError(ctx context.Context, err error) error {
	if db.closed.Load() {
		return &Error{NotConnected}
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return context.Canceled
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return &Error{Timeout}
	}
	var postgres *pgconn.PgError
	var mysql *native.MySQLError
	switch {
	case errors.As(err, &postgres):
		switch postgres.Code {
		case "25006":
			return &Error{ReadOnly}
		case "57014":
			return &Error{Timeout}
		}
	case errors.As(err, &mysql):
		switch mysql.Number {
		case 1792:
			return &Error{ReadOnly}
		case 3024:
			return &Error{Timeout}
		}
	case db.readonly && (errors.Is(err, sqlite3.AUTH) || errors.Is(err, sqlite3.READONLY)):
		return &Error{ReadOnly}
	}
	return &Error{QueryFailed}
}

func readsRows(word string) bool {
	switch word {
	case "SELECT", "WITH", "EXPLAIN", "SHOW", "DESCRIBE", "DESC", "PRAGMA", "VALUES", "TABLE":
		return true
	default:
		return false
	}
}

func firstWord(query string) string {
	for {
		query = strings.TrimLeftFunc(query, unicode.IsSpace)
		switch {
		case strings.HasPrefix(query, "--"), strings.HasPrefix(query, "#"):
			_, rest, _ := strings.Cut(query, "\n")
			query = rest
		case strings.HasPrefix(query, "/*"):
			if strings.HasPrefix(query, "/*!") || strings.HasPrefix(query, "/*M!") {
				return ""
			}
			_, rest, _ := strings.Cut(query[2:], "*/")
			query = rest
		default:
			end := strings.IndexFunc(query, func(c rune) bool { return !unicode.IsLetter(c) && c != '_' })
			if end >= 0 {
				query = query[:end]
			}
			return strings.ToUpper(query)
		}
	}
}
