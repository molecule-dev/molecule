//go:build cgo && (((linux || darwin) && (amd64 || arm64)) || (windows && amd64))

package duckdb

import (
	"database/sql"

	native "github.com/duckdb/duckdb-go/v2"
)

func openDriver(dsn string) (*sql.DB, error) {
	driver, err := native.NewConnector(dsn, nil)
	if err != nil {
		return nil, ErrConfig
	}
	return sql.OpenDB(driver), nil
}
