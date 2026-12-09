package sqlstore

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"reflect"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
)

const mysqlMaxResults = 10_000

// NewMySQL creates a store using MySQL's identifier, pagination and DML syntax.
func NewMySQL(pool database.Pool) *Store {
	return &Store{db: pool, mysql: true}
}

type mysqlColumn struct {
	kind  string
	extra string
}

func mysqlColumns(ctx context.Context, executor database.Executor, table string) (map[string]mysqlColumn, error) {
	result, err := executor.Query(ctx, `SELECT COLUMN_NAME AS name, DATA_TYPE AS kind, COLUMN_TYPE AS declaration, EXTRA AS extra
		FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = $1`, table)
	if err != nil {
		return nil, err
	}
	columns := make(map[string]mysqlColumn, len(result.Values))
	for _, row := range records(result) {
		name, nameOK := row["name"].(string)
		kind, kindOK := row["kind"].(string)
		declaration, declarationOK := row["declaration"].(string)
		extra, extraOK := row["extra"].(string)
		if !nameOK || !kindOK || !declarationOK || !extraOK {
			return nil, errors.New("mysql data store: invalid column metadata")
		}
		if kind == "tinyint" && strings.HasPrefix(declaration, "tinyint(1)") {
			kind = "boolean"
		}
		columns[name] = mysqlColumn{kind: kind, extra: extra}
	}
	return columns, nil
}

func mysqlReadRecords(ctx context.Context, executor database.Executor, table string, rows database.Rows) ([]database.Record, error) {
	const mysqlTinyTypeID = 1
	var tinyFields []int
	for index, field := range rows.Fields {
		if field.DataTypeID == mysqlTinyTypeID {
			tinyFields = append(tinyFields, index)
		}
	}
	if len(rows.Values) == 0 || len(tinyFields) == 0 {
		return records(rows), nil
	}
	columns, err := mysqlColumns(ctx, executor, table)
	if err != nil {
		return nil, err
	}
	for _, index := range tinyFields {
		if columns[rows.Fields[index].Name].kind != "boolean" {
			continue
		}
		for _, row := range rows.Values {
			switch value := row[index].(type) {
			case int64:
				row[index] = value != 0
			case uint64:
				row[index] = value != 0
			}
		}
	}
	return records(rows), nil
}

func mysqlCoerce(ctx context.Context, executor database.Executor, table string, data database.Record) (database.Record, error) {
	for _, value := range data {
		if mysqlNeedsCoercion(value) {
			columns, err := mysqlColumns(ctx, executor, table)
			if err != nil {
				return nil, err
			}
			return mysqlWriteValues(columns, data)
		}
	}
	return data, nil
}

func mysqlNeedsCoercion(value any) bool {
	switch value := value.(type) {
	case nil:
		return false
	case string:
		return len(value) >= 19 && value[10] == 'T'
	case time.Time, *time.Time:
		return true
	default:
		switch reflect.TypeOf(value).Kind() {
		case reflect.Array, reflect.Map, reflect.Pointer, reflect.Slice, reflect.Struct:
			return true
		}
		return false
	}
}

func mysqlWriteValues(columns map[string]mysqlColumn, data database.Record) (database.Record, error) {
	prepared := maps.Clone(data)
	for name, value := range data {
		switch columns[name].kind {
		case "json":
			switch value.(type) {
			case nil, string, []byte:
				continue
			}
			encoded, err := json.Marshal(value)
			if err != nil {
				return nil, errors.New("mysql data store: JSON field cannot be encoded")
			}
			prepared[name] = string(encoded)
		case "date", "datetime", "timestamp":
			switch value := value.(type) {
			case time.Time:
				prepared[name] = mysqlDateValue(columns[name].kind, value)
			case *time.Time:
				if value != nil {
					prepared[name] = mysqlDateValue(columns[name].kind, *value)
				}
			case string:
				if parsed, err := time.Parse(time.RFC3339Nano, value); err == nil {
					prepared[name] = mysqlDateValue(columns[name].kind, parsed)
				}
			}
		}
	}
	return prepared, nil
}

func mysqlDateValue(kind string, value time.Time) string {
	if kind == "date" {
		return value.UTC().Format(time.DateOnly)
	}
	return value.UTC().Format("2006-01-02 15:04:05.999999")
}

func (s *Store) mysqlCreate(ctx context.Context, table, quotedTable string, data database.Record) (database.Mutation, error) {
	return s.mysqlMutation(ctx, func(ctx context.Context) (database.Mutation, error) {
		executor := transaction.Executor(ctx, s.db)
		columns, err := mysqlColumns(ctx, executor, table)
		if err != nil {
			return database.Mutation{}, err
		}
		data, err := mysqlWriteValues(columns, data)
		if err != nil {
			return database.Mutation{}, err
		}
		id, column := data["id"], columns["id"]
		if id == nil && !strings.Contains(column.extra, "GENERATED") {
			switch column.kind {
			case "char", "varchar", "text", "tinytext", "mediumtext", "longtext":
				generated, err := uuid.NewRandom()
				if err != nil {
					return database.Mutation{}, err
				}
				if data == nil {
					data = database.Record{}
				}
				id = generated.String()
				data["id"] = id
			}
		}
		stmt := statement{store: s}
		fields, values, err := stmt.values(data)
		if err != nil {
			return database.Mutation{}, err
		}
		query := "INSERT INTO " + quotedTable + " (" + strings.Join(fields, ", ") + ") VALUES (" + strings.Join(values, ", ") + ")"
		count, err := executor.Exec(ctx, query, stmt.args...)
		if err != nil {
			return database.Mutation{}, err
		}
		if id == nil && column.extra == "auto_increment" {
			rows, err := executor.Query(ctx, "SELECT LAST_INSERT_ID()")
			if err != nil {
				return database.Mutation{}, err
			}
			if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
				return database.Mutation{}, errors.New("mysql data store: missing auto-incremented ID")
			}
			id = rows.Values[0][0]
		}
		return s.mysqlReadResult(ctx, table, id, count)
	})
}

func (s *Store) mysqlReadMutation(ctx context.Context, table string, id any, stmt statement, sql string) (database.Mutation, error) {
	return s.mysqlMutation(ctx, func(ctx context.Context) (database.Mutation, error) {
		count, err := transaction.Executor(ctx, s.db).Exec(ctx, sql, stmt.args...)
		if err != nil {
			return database.Mutation{}, err
		}
		return s.mysqlReadResult(ctx, table, id, count)
	})
}

func (s *Store) mysqlReadResult(ctx context.Context, table string, id any, count int64) (database.Mutation, error) {
	result := database.Mutation{Affected: count}
	if count == 0 || id == nil {
		return result, nil
	}
	row, err := s.FindByID(ctx, table, id)
	if err != nil {
		return database.Mutation{}, err
	}
	if row == nil {
		return database.Mutation{}, errors.New("mysql data store: updated row could not be read")
	}
	result.Data = row
	return result, nil
}

func (s *Store) mysqlMutation(ctx context.Context, operation func(context.Context) (database.Mutation, error)) (database.Mutation, error) {
	if transaction.PoolInContext(ctx, s.db) {
		return operation(ctx)
	}
	var result database.Mutation
	err := s.WithinTransaction(ctx, func(ctx context.Context, _ database.DataStore) error {
		var err error
		result, err = operation(ctx)
		return err
	})
	if err != nil {
		return database.Mutation{}, err
	}
	return result, nil
}
