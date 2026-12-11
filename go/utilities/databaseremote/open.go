package databaseremote

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	native "github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/ncruces/go-sqlite3"
	sqlite "github.com/ncruces/go-sqlite3/driver"
)

const defaultTimeout = 30 * time.Second

type handle struct {
	pool     *sql.DB
	engine   Engine
	database string
	readonly bool
	closed   atomic.Bool
}

// Connect validates the target under deployment policy and opens a bounded connection pool.
func Connect(ctx context.Context, input Connection, policy Options) (DB, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	db := &handle{engine: input.Type, readonly: input.ReadOnly}
	size := input.PoolSize
	if size == 0 {
		size = 4
	}
	var err error
	switch input.Type {
	case SQLite:
		db.database, size = "main", 1
		db.pool, err = openSQLite(input, policy)
	case PostgreSQL, MySQL:
		if size < 1 || size > 32 {
			return nil, &Error{InvalidConfig}
		}
		target, targetErr := resolveServer(ctx, input, policy)
		if targetErr != nil {
			return nil, targetErr
		}
		db.database = target.database
		if input.Type == PostgreSQL {
			db.database = "public"
			db.pool, err = openPostgreSQL(target)
		} else {
			db.pool, err = openMySQL(target)
		}
	default:
		return nil, &Error{UnsupportedType}
	}
	if err != nil {
		var public *Error
		if errors.As(err, &public) {
			return nil, public
		}
		return nil, &Error{ConnectionFailed}
	}
	db.pool.SetMaxOpenConns(size)
	db.pool.SetMaxIdleConns(size)
	if err = db.pool.PingContext(ctx); err != nil {
		db.pool.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, &Error{ConnectionFailed}
	}
	return db, nil
}

func openPostgreSQL(target serverTarget) (*sql.DB, error) {
	config, err := pgx.ParseConfig("host=localhost port=5432 user=remote dbname=postgres sslmode=disable sslnegotiation=postgres target_session_attrs=any passfile=''")
	if err != nil {
		return nil, err
	}
	config.Host, config.Port = target.address, target.port
	config.User, config.Password, config.Database = target.user, target.password, target.database
	config.TLSConfig = target.tlsSettings()
	config.RuntimeParams = map[string]string{"statement_timeout": strconv.FormatInt(defaultTimeout.Milliseconds(), 10)}
	config.DefaultQueryExecMode = pgx.QueryExecModeDescribeExec
	if target.secure == "prefer" {
		config.Fallbacks = []*pgconn.FallbackConfig{{Host: target.address, Port: target.port}}
	}
	return stdlib.OpenDB(*config), nil
}

func openMySQL(target serverTarget) (*sql.DB, error) {
	config := native.NewConfig()
	config.Net = "tcp"
	config.Addr = net.JoinHostPort(target.address, strconv.Itoa(int(target.port)))
	config.User, config.Passwd, config.DBName = target.user, target.password, target.database
	config.TLS, config.ParseTime, config.Timeout = target.tlsSettings(), true, 10*time.Second
	connector, err := native.NewConnector(config)
	if err != nil {
		return nil, err
	}
	return sql.OpenDB(connector), nil
}

func openSQLite(input Connection, policy Options) (*sql.DB, error) {
	path, err := sqliteFile(input.URL, policy.SQLiteRoots)
	if err != nil {
		return nil, err
	}
	dsn := path
	if path != ":memory:" {
		settings := url.Values{}
		if input.ReadOnly {
			settings.Set("mode", "ro")
		}
		dsn = (&url.URL{Scheme: "file", Path: path, RawQuery: settings.Encode()}).String()
	}
	return sqlite.Open(dsn, func(conn *sqlite3.Conn) error {
		if err := conn.Exec("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF"); err != nil {
			return err
		}
		return conn.SetAuthorizer(func(action sqlite3.AuthorizerActionCode, name, arg, _, _ string) sqlite3.AuthorizerReturnCode {
			return authorizeSQLite(input.ReadOnly, action, name, arg)
		})
	})
}

func authorizeSQLite(readonly bool, action sqlite3.AuthorizerActionCode, name, arg string) sqlite3.AuthorizerReturnCode {
	switch action {
	case sqlite3.AUTH_ATTACH, sqlite3.AUTH_DETACH, sqlite3.AUTH_CREATE_VTABLE, sqlite3.AUTH_DROP_VTABLE:
		return sqlite3.AUTH_DENY
	case sqlite3.AUTH_FUNCTION:
		switch strings.ToLower(arg) {
		case "load_extension", "readfile", "writefile", "zipfile":
			return sqlite3.AUTH_DENY
		}
	case sqlite3.AUTH_PRAGMA:
		switch strings.ToLower(name) {
		case "table_info", "table_xinfo", "index_info", "index_xinfo", "index_list", "foreign_key_list":
			return sqlite3.AUTH_OK
		case "database_list", "schema_version", "user_version", "foreign_keys", "query_only":
			if arg == "" {
				return sqlite3.AUTH_OK
			}
		}
		return sqlite3.AUTH_DENY
	default:
		if readonly && action != sqlite3.AUTH_SELECT && action != sqlite3.AUTH_READ && action != sqlite3.AUTH_RECURSIVE {
			return sqlite3.AUTH_DENY
		}
	}
	return sqlite3.AUTH_OK
}

func (db *handle) Type() Engine   { return db.engine }
func (db *handle) ReadOnly() bool { return db.readonly }

func (db *handle) Disconnect() error {
	if !db.closed.Swap(true) && db.pool.Close() != nil {
		return &Error{ConnectionFailed}
	}
	return nil
}
