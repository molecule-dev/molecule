package sqlstore

import (
	"context"
	"encoding/json"
	"errors"
	"maps"

	"github.com/molecule-dev/molecule/go/core/database"
)

// NewDuckDB reads typed JSON in the store and leaves raw pool queries unchanged.
func NewDuckDB(pool database.Pool) *Store {
	return &Store{db: pool, duckdb: true}
}

func duckdbJSONColumns(ctx context.Context, executor database.Executor, table string) (map[string]bool, error) {
	rows, err := executor.Query(ctx, `SELECT column_name FROM information_schema.columns
		WHERE table_name=$1 AND table_schema=current_schema() AND table_catalog=current_database() AND data_type='JSON'`, table)
	if err != nil {
		return nil, err
	}
	columns := make(map[string]bool, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 1 {
			return nil, errors.New("data store: invalid DuckDB column metadata")
		}
		name, ok := row[0].(string)
		if !ok || name == "" {
			return nil, errors.New("data store: invalid DuckDB JSON column")
		}
		columns[name] = true
	}
	return columns, nil
}

func duckdbEncodeJSON(data database.Record, columns map[string]bool) (database.Record, error) {
	var encoded database.Record
	for column := range columns {
		var text string
		switch value := data[column].(type) {
		case nil, string:
			continue
		case []byte:
			text = string(value)
		default:
			wire, err := json.Marshal(value)
			if err != nil {
				return nil, errors.New("data store: invalid DuckDB JSON value")
			}
			text = string(wire)
		}
		if encoded == nil {
			encoded = maps.Clone(data)
		}
		encoded[column] = text
	}
	if encoded == nil {
		return data, nil
	}
	return encoded, nil
}

func duckdbDecodeJSON(results []database.Record, columns map[string]bool) error {
	if len(columns) == 0 {
		return nil
	}
	for _, result := range results {
		for column := range columns {
			value, ok := result[column].(string)
			if !ok {
				continue
			}
			var decoded any
			if json.Unmarshal([]byte(value), &decoded) != nil {
				return errors.New("data store: invalid DuckDB JSON column value")
			}
			result[column] = decoded
		}
	}
	return nil
}
