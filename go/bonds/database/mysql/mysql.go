//go:build !js

// Package mysql implements the database pool contract using MySQL prepared statements.
package mysql

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	native "github.com/go-sql-driver/mysql"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/lifecycle"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlstore"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

// Config configures a MySQL pool and optional sanitized failure observer.
type Config struct {
	URL            string            `json:"-"`
	ObserveFailure database.Observer `json:"-"`
}

func (Config) String() string     { return "MySQL pool configuration" }
func (c Config) GoString() string { return c.String() }

// Pool owns MySQL database connections.
type Pool struct {
	db      *sql.DB
	version int
	observe database.Observer
}

var _ database.Pool = (*Pool)(nil)
var _ database.Stores = (*Pool)(nil)

// Open creates and verifies a MySQL pool.
func Open(ctx context.Context, address string) (database.Pool, error) {
	return OpenConfig(ctx, Config{URL: address})
}

// OpenConfig creates a MySQL pool with optional failure telemetry.
func OpenConfig(ctx context.Context, settings Config) (*Pool, error) {
	cfg, err := config(settings.URL)
	if err != nil {
		return nil, err
	}
	return openNative(ctx, cfg, settings.ObserveFailure)
}

// OpenApplication configures quoted Molecule SQL identifiers and UTC timestamps
// on every connection, including connections opened after a server restart.
func OpenApplication(ctx context.Context, address string) (database.Pool, error) {
	cfg, err := config(address)
	if err != nil {
		return nil, err
	}
	cfg.Params = map[string]string{
		"sql_mode":  "CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'ANSI_QUOTES', 'NO_BACKSLASH_ESCAPES')",
		"time_zone": "'+00:00'",
	}
	return openNative(ctx, cfg, nil)
}

func openNative(ctx context.Context, cfg *native.Config, observe database.Observer) (*Pool, error) {
	connector, err := native.NewConnector(cfg)
	if err != nil {
		return nil, errors.New("mysql: invalid driver configuration")
	}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(20)
	db.SetMaxIdleConns(5)
	db.SetConnMaxLifetime(5 * time.Minute)
	p := &Pool{db: db, observe: observe}
	var version string
	if err = db.QueryRowContext(ctx, "SELECT VERSION()").Scan(&version); err != nil {
		p.track("connect", err)
		return nil, errors.Join(err, db.Close())
	}
	p.version = versionNumber(version)
	return p, nil
}

func config(raw string) (*native.Config, error) {
	address, err := url.Parse(raw)
	if err != nil || address.Scheme != "mysql" || address.Hostname() == "" || address.User == nil {
		return nil, errors.New("mysql: expected a mysql connection URL")
	}
	cfg := native.NewConfig()
	cfg.Net = "tcp"
	host := address.Hostname()
	port := address.Port()
	if port == "" {
		port = "3306"
	}
	cfg.Addr = net.JoinHostPort(host, port)
	cfg.User = address.User.Username()
	cfg.Passwd, _ = address.User.Password()
	cfg.DBName = strings.TrimPrefix(address.Path, "/")
	cfg.ParseTime = true
	cfg.ClientFoundRows = true
	cfg.Timeout = 5 * time.Second
	cfg.ReadTimeout = 30 * time.Second
	cfg.WriteTimeout = 30 * time.Second
	if host != "localhost" && host != "127.0.0.1" && host != "::1" {
		cfg.TLSConfig = "true"
	}
	if mode := address.Query().Get("tls"); mode != "" {
		if mode != "true" && mode != "false" {
			return nil, errors.New("mysql: expected tls=true or tls=false")
		}
		cfg.TLSConfig = mode
	}
	return cfg, nil
}

func versionNumber(raw string) int {
	parts := strings.SplitN(raw, ".", 3)
	version := 0
	for _, part := range parts {
		original := strings.TrimLeft(part, "0123456789")
		number, _ := strconv.Atoi(part[:len(part)-len(original)])
		version = version*100 + number
	}
	return version
}

// Close releases this pool.
func (p *Pool) Close() error { return p.db.Close() }

// DataStore returns a transactional CRUD adapter over this pool.
func (p *Pool) DataStore() database.DataStore { return sqlstore.NewMySQL(p) }

// ForUpdateClause locks the selected row for an active transaction.
func (*Pool) ForUpdateClause() string { return " FOR UPDATE" }

// UUIDDefaultExpression provides the native SQL default for generated IDs.
func (*Pool) UUIDDefaultExpression() string { return "(UUID())" }

// IndexedTextType preserves exact UTF-8 bytes in MySQL indexes.
func (*Pool) IndexedTextType(maxBytes int) string {
	return "VARBINARY(" + strconv.Itoa(maxBytes) + ")"
}

// RegisterLifecycle attaches an app-scoped readiness check and ordered shutdown hook for this pool.
func (p *Pool) RegisterLifecycle(bindings *processlifecycle.Bindings) (func(), error) {
	return lifecycle.Register(bindings, p, "MySQL accepts a query")
}

// Ping queries server availability.
func (p *Pool) Ping(ctx context.Context) error {
	if transaction.PoolInContext(ctx, p) {
		return database.ErrTransactionContext
	}
	err := p.db.PingContext(ctx)
	p.track("ping", err)
	return err
}

// Exec executes a prepared statement using the current connection SQL mode.
func (p *Pool) Exec(ctx context.Context, statement string, args ...any) (int64, error) {
	conn, err := p.checkout(ctx)
	if err != nil {
		return 0, err
	}
	defer conn.Close()
	return executor{native: conn, pool: p}.Exec(ctx, statement, args...)
}

// Query executes a prepared query and materializes its results.
func (p *Pool) Query(ctx context.Context, statement string, args ...any) (database.Rows, error) {
	conn, err := p.checkout(ctx)
	if err != nil {
		return database.Rows{}, err
	}
	defer conn.Close()
	return executor{native: conn, pool: p}.Query(ctx, statement, args...)
}

func (p *Pool) checkout(ctx context.Context) (*sql.Conn, error) {
	if transaction.PoolInContext(ctx, p) {
		return nil, database.ErrTransactionContext
	}
	conn, err := p.db.Conn(ctx)
	p.track("connect", err)
	return conn, err
}

// Connect reserves one connection. Closing a checkout discards its native
// session so settings changed by one caller cannot affect another.
func (p *Pool) Connect(ctx context.Context) (database.Connection, error) {
	conn, err := p.checkout(ctx)
	if err != nil {
		return nil, err
	}
	return &connection{executor: executor{native: conn, pool: p, session: true}, conn: conn}, nil
}

// Begin starts a MySQL transaction.
func (p *Pool) Begin(ctx context.Context) (database.Transaction, error) {
	if transaction.PoolInContext(ctx, p) {
		return nil, database.ErrNestedTransaction
	}
	tx, err := p.db.BeginTx(ctx, nil)
	p.track("begin", err)
	if err != nil {
		return nil, err
	}
	return &txHandle{executor: executor{native: tx, pool: p, inTransaction: true}, tx: tx}, nil
}

// WithinTransaction commits fn on success and rolls back on failure or panic.
func (p *Pool) WithinTransaction(ctx context.Context, fn func(context.Context, database.Transaction) error) error {
	return transaction.Within(ctx, p, fn)
}

func (p *Pool) track(operation string, err error) {
	if p.observe == nil || err == nil {
		return
	}
	code := "error"
	var sqlError *native.MySQLError
	if errors.As(err, &sqlError) {
		code = strconv.Itoa(int(sqlError.Number))
	}
	p.observe(database.Failure{Bond: "database-mysql", Operation: operation, Code: code})
}

var uniqueKey = regexp.MustCompile(` for key '(?:[A-Za-z0-9_-]+\.)?([A-Za-z0-9_-]+)'$`)

func normalize(err error) error {
	if errors.Is(err, sql.ErrTxDone) {
		return errors.Join(database.ErrTransactionFinished, err)
	}
	var sqlError *native.MySQLError
	if errors.As(err, &sqlError) && sqlError.Number == 1062 {
		violation := &database.UniqueViolation{Cause: err}
		if key := uniqueKey.FindStringSubmatch(sqlError.Message); key != nil {
			violation.Constraint = key[1]
		}
		return violation
	}
	return err
}

type nativeExecutor interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type executor struct {
	native                 nativeExecutor
	pool                   *Pool
	session, inTransaction bool
}

func (e executor) statement(ctx context.Context, sqlText string, args []any) (string, []any, error) {
	var mode string
	if err := e.native.QueryRowContext(ctx, "SELECT @@SESSION.sql_mode").Scan(&mode); err != nil {
		return "", nil, normalize(err)
	}
	statement, bound, executable, err := bind(sqlText, mode, e.pool.version, args)
	if err != nil {
		return "", nil, err
	}
	if err = transaction.CheckSQL(executable); err != nil {
		return "", nil, err
	}
	for part := range strings.SplitSeq(strings.ToUpper(executable), ";") {
		fields := strings.Fields(part)
		if len(fields) == 0 {
			continue
		}
		switch fields[0] {
		case "SET", "USE", "LOCK", "UNLOCK":
			if !e.session {
				return "", nil, database.ErrTransactionSQL
			}
		case "ALTER", "CREATE", "DROP", "RENAME", "TRUNCATE", "ANALYZE", "OPTIMIZE", "REPAIR", "FLUSH", "GRANT", "REVOKE", "CALL":
			if e.inTransaction {
				return "", nil, database.ErrTransactionSQL
			}
		}
	}
	values, err := mysqlParameterValues(bound)
	return statement, values, err
}

func mysqlParameterValues(values []any) ([]any, error) {
	for i, value := range values {
		if driver.IsValue(value) {
			continue
		}
		if _, ok := value.(driver.Valuer); ok {
			continue
		}
		base := reflect.ValueOf(value)
		for base.Kind() == reflect.Pointer && !base.IsNil() {
			base = base.Elem()
		}
		if base.Type() == reflect.TypeFor[time.Time]() || base.Kind() == reflect.Slice && base.Type().Elem().Kind() == reflect.Uint8 {
			continue
		}
		switch base.Kind() {
		case reflect.Array, reflect.Map, reflect.Slice, reflect.Struct:
			encoded, err := json.Marshal(value)
			if err != nil {
				return nil, ErrBind
			}
			values[i] = string(encoded)
		}
	}
	return values, nil
}

func (e executor) Exec(ctx context.Context, sqlText string, args ...any) (_ int64, err error) {
	defer func() { e.pool.track("exec", err) }()
	sqlText, args, err = e.statement(ctx, sqlText, args)
	if err != nil {
		return 0, err
	}
	result, err := e.native.ExecContext(ctx, sqlText, args...)
	if err != nil {
		return 0, normalize(err)
	}
	return result.RowsAffected()
}

func (e executor) Query(ctx context.Context, sqlText string, args ...any) (out database.Rows, err error) {
	defer func() { e.pool.track("query", err) }()
	sqlText, args, err = e.statement(ctx, sqlText, args)
	if err != nil {
		return out, err
	}
	rows, err := e.native.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return out, normalize(err)
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	columns, err := rows.ColumnTypes()
	if err != nil {
		return out, err
	}
	out.Fields = make([]database.Field, len(columns))
	for i, column := range columns {
		out.Fields[i] = database.Field{Name: column.Name(), DataTypeID: mysqlTypeID(column.DatabaseTypeName())}
	}
	out.Values = make([][]any, 0)
	for rows.Next() {
		row, ptrs := make([]any, len(columns)), make([]any, len(columns))
		for i := range row {
			ptrs[i] = &row[i]
		}
		if err = rows.Scan(ptrs...); err != nil {
			return database.Rows{}, err
		}
		for i, value := range row {
			data, ok := value.([]byte)
			if !ok {
				continue
			}
			switch columns[i].DatabaseTypeName() {
			case "CHAR", "VARCHAR", "TEXT", "TINYTEXT", "MEDIUMTEXT", "LONGTEXT", "DECIMAL", "ENUM", "SET", "TIME":
				row[i] = string(data)
			case "JSON":
				row[i] = json.RawMessage(data)
			}
		}
		out.Values = append(out.Values, row)
	}
	return out, normalize(rows.Err())
}

// The Go driver reports a textual type name. Leave the ID unset when that
// name is shared by more than one MySQL wire type.
func mysqlTypeID(name string) uint32 {
	switch strings.TrimPrefix(name, "UNSIGNED ") {
	case "TINYINT":
		return 1
	case "SMALLINT":
		return 2
	case "INT":
		return 3
	case "FLOAT":
		return 4
	case "DOUBLE":
		return 5
	case "NULL":
		return 6
	case "TIMESTAMP":
		return 7
	case "BIGINT":
		return 8
	case "MEDIUMINT":
		return 9
	case "TIME":
		return 11
	case "DATETIME":
		return 12
	case "YEAR":
		return 13
	case "BIT":
		return 16
	case "JSON":
		return 245
	case "TINYTEXT", "TINYBLOB":
		return 249
	case "MEDIUMTEXT", "MEDIUMBLOB":
		return 250
	case "LONGTEXT", "LONGBLOB":
		return 251
	case "TEXT", "BLOB":
		return 252
	case "CHAR", "BINARY":
		return 254
	case "GEOMETRY":
		return 255
	default:
		return 0
	}
}

type connection struct {
	executor
	conn *sql.Conn
	mu   sync.Mutex
}

func (c *connection) Exec(ctx context.Context, statement string, args ...any) (int64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.executor.Exec(ctx, statement, args...)
}

func (c *connection) Query(ctx context.Context, statement string, args ...any) (database.Rows, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.executor.Query(ctx, statement, args...)
}

func (c *connection) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	err := c.conn.Raw(func(any) error { return driver.ErrBadConn })
	if errors.Is(err, driver.ErrBadConn) || errors.Is(err, sql.ErrConnDone) {
		return nil
	}
	return errors.Join(err, c.conn.Close())
}

type txHandle struct {
	executor
	tx     *sql.Tx
	mu     sync.Mutex
	closed bool
}

func (t *txHandle) Exec(ctx context.Context, statement string, args ...any) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return 0, database.ErrTransactionFinished
	}
	count, err := t.executor.Exec(ctx, statement, args...)
	return count, t.followError(err)
}

func (t *txHandle) Query(ctx context.Context, statement string, args ...any) (database.Rows, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return database.Rows{}, database.ErrTransactionFinished
	}
	rows, err := t.executor.Query(ctx, statement, args...)
	return rows, t.followError(err)
}

func (t *txHandle) followError(err error) error {
	var nativeError *native.MySQLError
	terminal := errors.Is(err, sql.ErrTxDone) || errors.Is(err, driver.ErrBadConn) ||
		errors.As(err, &nativeError) && (nativeError.Number == 1213 || nativeError.Number == 1205)
	if terminal {
		return errors.Join(database.ErrTransactionFinished, err, t.rollback())
	}
	return err
}

func (t *txHandle) Commit(ctx context.Context) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return database.ErrTransactionFinished
	}
	if err := ctx.Err(); err != nil {
		return errors.Join(err, t.rollback())
	}
	t.closed = true
	err := normalize(t.tx.Commit())
	t.pool.track("commit", err)
	return err
}

func (t *txHandle) Rollback(_ context.Context) error { return t.Close() }

func (t *txHandle) Close() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.rollback()
}

func (t *txHandle) rollback() error {
	if t.closed {
		return nil
	}
	t.closed = true
	err := t.tx.Rollback()
	if errors.Is(err, sql.ErrTxDone) {
		return nil
	}
	t.pool.track("rollback", err)
	return err
}
