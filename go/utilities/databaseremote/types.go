// Package databaseremote connects to explicitly authorized databases for inspection.
package databaseremote

import (
	"context"
	"fmt"
	"log/slog"
	"net/netip"
	"time"
)

type Engine string

const (
	PostgreSQL Engine = "postgresql"
	MySQL      Engine = "mysql"
	SQLite     Engine = "sqlite"
)

type ErrorCode string

const (
	ConnectionFailed ErrorCode = "connection-failed"
	InvalidConfig    ErrorCode = "invalid-config"
	NotConnected     ErrorCode = "not-connected"
	QueryFailed      ErrorCode = "query-failed"
	ReadOnly         ErrorCode = "readonly-violation"
	RefusedTarget    ErrorCode = "refused-target"
	TableNotFound    ErrorCode = "table-not-found"
	Timeout          ErrorCode = "timeout"
	UnsupportedType  ErrorCode = "unsupported-type"
)

type Error struct{ Code ErrorCode }

func (e *Error) Error() string { return fmt.Sprintf("remote database: %s", e.Code) }

func (e *Error) Is(target error) bool {
	other, ok := target.(*Error)
	return ok && other.Code == e.Code
}

type Connection struct {
	URL      string `json:"url"`
	Type     Engine `json:"type"`
	ReadOnly bool   `json:"readonly,omitempty"`
	PoolSize int    `json:"poolSize,omitempty"`
}

func (Connection) String() string     { return "remote database configuration" }
func (c Connection) GoString() string { return c.String() }

// LogValue describes the connection without exposing the URL or its credentials.
func (c Connection) LogValue() slog.Value {
	return slog.GroupValue(slog.String("type", string(c.Type)), slog.Bool("readonly", c.ReadOnly), slog.Int("poolSize", c.PoolSize))
}

type Resolver interface {
	LookupNetIP(context.Context, string, string) ([]netip.Addr, error)
}

// Options are deployment policy. Callers do not supply them in Connection.
type Options struct {
	AllowPrivateNetworks bool
	SQLiteRoots          []string
	Resolver             Resolver
}

type QueryOptions struct {
	Timeout time.Duration
	MaxRows int
}

type QueryColumn struct {
	Name     string `json:"name"`
	DataType string `json:"dataType,omitempty"`
}

type QueryResult struct {
	Columns         []QueryColumn    `json:"columns"`
	Rows            []map[string]any `json:"rows"`
	RowCount        int64            `json:"rowCount"`
	ExecutionTimeMs int64            `json:"executionTimeMs"`
	Truncated       bool             `json:"truncated,omitempty"`
	engine          Engine
}

type SchemaInfo struct {
	Name string `json:"name"`
}

type TableInfo struct {
	Schema string `json:"schema"`
	Name   string `json:"name"`
	Type   string `json:"type"`
}

type ColumnSchema struct {
	Name         string  `json:"name"`
	DataType     string  `json:"dataType"`
	Nullable     bool    `json:"nullable"`
	PrimaryKey   bool    `json:"primaryKey"`
	DefaultValue *string `json:"defaultValue,omitempty"`
}

type IndexSchema struct {
	Name    string   `json:"name"`
	Columns []string `json:"columns"`
	Unique  bool     `json:"unique"`
}

type ForeignKeySchema struct {
	Name              string   `json:"name"`
	Columns           []string `json:"columns"`
	ReferencedSchema  string   `json:"referencedSchema,omitempty"`
	ReferencedTable   string   `json:"referencedTable"`
	ReferencedColumns []string `json:"referencedColumns"`
}

type TableSchema struct {
	Schema      string             `json:"schema"`
	Name        string             `json:"name"`
	Columns     []ColumnSchema     `json:"columns"`
	Indexes     []IndexSchema      `json:"indexes"`
	ForeignKeys []ForeignKeySchema `json:"foreignKeys"`
}

type DB interface {
	Type() Engine
	ReadOnly() bool
	ListSchemas(context.Context) ([]SchemaInfo, error)
	ListTables(context.Context, string) ([]TableInfo, error)
	DescribeTable(context.Context, string, string) (TableSchema, error)
	RunQuery(context.Context, string, []any, QueryOptions) (QueryResult, error)
	Disconnect() error
}
