//go:build !cgo || !(((linux || darwin) && (amd64 || arm64)) || (windows && amd64))

package duckdb

import "database/sql"

func openDriver(string) (*sql.DB, error) { return nil, ErrUnavailable }
