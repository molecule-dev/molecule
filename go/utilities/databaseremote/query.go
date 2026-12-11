package databaseremote

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"time"
	"unicode"

	native "github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/ncruces/go-sqlite3"
	sqlite "github.com/ncruces/go-sqlite3/driver"
)

var postgresTypes = pgtype.NewMap()

// MySQL clients report protocol type codes for ordinary query values. The SQL
// driver exposes their names, with the signedness and text collation expanded.
var mysqlWireTypes = map[string]string{
	"TINYINT": "1", "BOOLEAN": "1", "SMALLINT": "2", "INT": "3", "FLOAT": "4",
	"DOUBLE": "5", "NULL": "6", "TIMESTAMP": "7", "BIGINT": "8", "MEDIUMINT": "9",
	"DATE": "10", "TIME": "11", "DATETIME": "12", "YEAR": "13", "BIT": "16",
	"VECTOR": "242", "JSON": "245", "DECIMAL": "246",
	"TINYBLOB": "249", "TINYTEXT": "249", "MEDIUMBLOB": "250", "MEDIUMTEXT": "250",
	"LONGBLOB": "251", "LONGTEXT": "251", "BLOB": "252", "TEXT": "252",
	"VARCHAR": "253", "VARBINARY": "253", "CHAR": "254", "BINARY": "254", "GEOMETRY": "255",
}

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
	var sqliteTypes []string
	if db.readonly && db.engine != SQLite {
		tx, err := db.pool.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return QueryResult{}, db.queryError(ctx, err)
		}
		defer tx.Rollback()
		runner = tx
	} else if db.engine == SQLite || db.engine == PostgreSQL && (!reads || verb == "WITH") {
		conn, err := db.pool.Conn(ctx)
		if err != nil {
			return QueryResult{}, db.queryError(ctx, err)
		}
		defer conn.Close()
		var columns int
		columns, sqliteTypes, err = statementColumns(ctx, conn, query)
		if err != nil {
			return QueryResult{}, db.queryError(ctx, err)
		}
		reads = columns != 0
		runner = conn
	}
	stmt, err := runner.PrepareContext(ctx, query)
	if err != nil {
		return QueryResult{}, db.queryError(ctx, err)
	}
	defer stmt.Close()
	result := QueryResult{Columns: []QueryColumn{}, Rows: []map[string]any{}, engine: db.engine}
	if reads {
		err = readRows(ctx, stmt, params, options.MaxRows, sqliteTypes, &result)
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

// Inspect row-producing statements and preserve SQLite's declared type names.
// The connection stays pinned between preparation and execution, including for temporary tables.
func statementColumns(ctx context.Context, conn *sql.Conn, query string) (int, []string, error) {
	var columns int
	var sqliteTypes []string
	err := conn.Raw(func(driver any) error {
		switch native := driver.(type) {
		case *stdlib.Conn:
			statement, err := native.Conn().Prepare(ctx, "", query)
			if err != nil {
				return err
			}
			columns = len(statement.Fields)
			return nil
		case sqlite.Conn:
			prepared, err := native.PrepareContext(ctx, query)
			if err != nil {
				return err
			}
			if statement, ok := prepared.(interface {
				ColumnCount() int
				ColumnDeclType(int) string
			}); ok {
				columns = statement.ColumnCount()
				sqliteTypes = make([]string, columns)
				for i := range sqliteTypes {
					sqliteTypes[i] = statement.ColumnDeclType(i)
				}
				return prepared.Close()
			}
			return errors.Join(errors.New("remote database: missing SQLite statement metadata"), prepared.Close())
		default:
			return errors.New("remote database: missing statement metadata")
		}
	})
	return columns, sqliteTypes, err
}

func readRows(ctx context.Context, stmt *sql.Stmt, params []any, max int, sqliteTypes []string, result *QueryResult) error {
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
	engine := result.engine
	for i, column := range columns {
		dataType := columnType(engine, column.DatabaseTypeName())
		if i < len(sqliteTypes) {
			dataType = sqliteTypes[i]
		}
		result.Columns = append(result.Columns, QueryColumn{column.Name(), dataType})
		destinations[i] = &values[i]
	}
	var total int64
	for rows.Next() {
		total++
		if len(result.Rows) == max {
			result.Truncated = true
			continue
		}
		if err := rows.Scan(destinations...); err != nil {
			return err
		}
		row := make(map[string]any, len(columns))
		for i, column := range columns {
			value := values[i]
			if data, ok := value.([]byte); ok && engine != SQLite {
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
	if engine == PostgreSQL {
		result.RowCount = total
	}
	return rows.Err()
}

func columnType(engine Engine, name string) string {
	switch engine {
	case PostgreSQL:
		// pgx's SQL adapter returns known type names and the OID for unknown types.
		if dataType, ok := postgresTypes.TypeForName(strings.ToLower(name)); ok {
			return strconv.FormatUint(uint64(dataType.OID), 10)
		}
	case MySQL:
		if code, ok := mysqlWireTypes[strings.TrimPrefix(name, "UNSIGNED ")]; ok {
			return code
		}
	}
	return name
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
