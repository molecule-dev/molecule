// Package sqlstore implements shared, parameterized CRUD for SQL database bonds.
package sqlstore

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"math"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
)

// Store is a database-agnostic CRUD adapter.
type Store struct {
	db                 database.Pool
	offsetWithoutLimit string
	needsGeneratedID   func(context.Context, database.Executor, string) (bool, error)
	mysql              bool
	duckdb             bool
	postgresql         bool
}

var _ database.TransactionalDataStore = (*Store)(nil)
var _ database.PoolScopedStore = (*Store)(nil)
var _ database.SchemaInspector = (*Store)(nil)

// New creates a CRUD adapter. SQLite and PostgreSQL use different modifiers
// for offset-only queries.
func New(db database.Pool, offsetWithoutLimit string) *Store {
	return &Store{db: db, offsetWithoutLimit: offsetWithoutLimit}
}

// NewWithGeneratedIDs fills an omitted ID only when the active schema requires it.
func NewWithGeneratedIDs(db database.Pool, offsetWithoutLimit string, inspect func(context.Context, database.Executor, string) (bool, error)) *Store {
	return &Store{db: db, offsetWithoutLimit: offsetWithoutLimit, needsGeneratedID: inspect}
}

// NewPostgreSQL creates the adapter for PostgreSQL and its compatible engines.
func NewPostgreSQL(db database.Pool, inspect func(context.Context, database.Executor, string) (bool, error)) *Store {
	return &Store{db: db, needsGeneratedID: inspect, postgresql: true}
}

// RoundFractionalLimit applies PostgreSQL's conversion of numeric LIMIT values.
func (s *Store) RoundFractionalLimit(value float64) (int, bool) {
	if !s.postgresql || math.IsNaN(value) || value < 0 || value > 10_000 {
		return 0, false
	}
	return int(math.Round(value)), true
}

func (s *Store) TransactionPool() database.Pool { return s.db }

// WithinTransaction runs resource operations in a transaction on this store.
func (s *Store) WithinTransaction(ctx context.Context, fn func(context.Context, database.DataStore) error) error {
	return transaction.Within(ctx, s.db, func(ctx context.Context, _ database.Transaction) error {
		return fn(ctx, s)
	})
}

func (s *Store) LockKey(ctx context.Context, key string) (bool, error) {
	locker, ok := transaction.Executor(ctx, s.db).(database.TransactionKeyLocker)
	if !ok {
		return false, nil
	}
	return locker.LockKey(ctx, key)
}

func (s *Store) TableColumns(ctx context.Context, table string) ([]string, error) {
	quoted, err := s.tableIdentifier(table)
	if err != nil {
		return nil, err
	}
	executor := transaction.Executor(ctx, s.db)
	if inspector, ok := executor.(database.SchemaInspector); ok {
		return inspector.TableColumns(ctx, table)
	}
	rows, err := executor.Query(ctx, "SELECT * FROM "+quoted+" WHERE 1 = 0")
	if err != nil {
		return nil, err
	}
	columns := make([]string, len(rows.Fields))
	for i, field := range rows.Fields {
		columns[i] = field.Name
	}
	return columns, nil
}

var sqlIdentifier = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
var sqlTableIdentifier = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]*$`)

func (s *Store) tableIdentifier(table string) (string, error) {
	if !sqlTableIdentifier.MatchString(table) {
		return "", errors.New("data store: invalid table identifier")
	}
	return s.quote(table), nil
}

func (s *Store) identifier(field string) (string, error) {
	pattern := sqlIdentifier
	if s.mysql {
		pattern = sqlTableIdentifier
	}
	if !pattern.MatchString(field) {
		return "", errors.New("data store: invalid identifier")
	}
	return s.quote(field), nil
}

func (s *Store) quote(name string) string {
	if s.mysql {
		return "`" + name + "`"
	}
	return `"` + name + `"`
}

func (s *Store) identifiers(fields []string) ([]string, error) {
	result := make([]string, len(fields))
	for i, field := range fields {
		var err error
		result[i], err = s.identifier(field)
		if err != nil {
			return nil, err
		}
	}
	return result, nil
}

type statement struct {
	jsonColumns map[string]bool
	args        []any
	store       *Store
}

func (s *statement) bind(value any) string {
	s.args = append(s.args, value)
	return fmt.Sprintf("$%d", len(s.args))
}

func (s *statement) where(filters []database.Condition, required bool) (string, error) {
	if len(filters) == 0 {
		if required {
			return "", errors.New("data store: a mutation requires filters")
		}
		return "", nil
	}
	clauses := make([]string, len(filters))
	for i, filter := range filters {
		clause, err := s.clause(filter, required)
		if err != nil {
			return "", err
		}
		clauses[i] = clause
	}
	return " WHERE " + strings.Join(clauses, " AND "), nil
}

func (s *statement) clause(filter database.Condition, mutation bool) (string, error) {
	field, err := s.store.identifier(filter.Field)
	if err != nil {
		return "", err
	}
	switch filter.Operator {
	case database.Equal, database.NotEqual, database.Greater, database.Less, database.AtLeast, database.AtMost:
		if filter.Value == nil {
			return "", errors.New("data store: use a null filter to compare null")
		}
		value := s.bind(filter.Value)
		if filter.Chronological {
			field, value = database.TimestampExpression(s.store.db, field), database.TimestampExpression(s.store.db, value)
		}
		return field + " " + string(filter.Operator) + " " + value, nil
	case database.IsNull:
		return field + " IS NULL", nil
	case database.IsNotNull:
		return field + " IS NOT NULL", nil
	case database.EqualFold:
		value, ok := filter.Value.(string)
		if !ok {
			return "", errors.New("data store: case-folded equality requires a string")
		}
		return "LOWER(" + field + ") = LOWER(" + s.bind(value) + ")", nil
	case database.In, database.NotIn:
		values := reflect.ValueOf(filter.Value)
		if !values.IsValid() || (values.Kind() != reflect.Slice && values.Kind() != reflect.Array) {
			return "", errors.New("data store: membership filter requires a nonempty array")
		}
		if values.Len() == 0 {
			if s.store.mysql && filter.Operator == database.In {
				return "1 = 0", nil
			}
			if s.store.mysql && !mutation {
				return "1 = 1", nil
			}
			return "", errors.New("data store: membership filter requires a nonempty array")
		}
		members := make([]string, values.Len())
		for i := range members {
			members[i] = s.bind(values.Index(i).Interface())
		}
		operator := " IN "
		if filter.Operator == database.NotIn {
			operator = " NOT IN "
		}
		return field + operator + "(" + strings.Join(members, ", ") + ")", nil
	case database.Like, database.ContainsFold:
		value, ok := filter.Value.(string)
		if !ok {
			return "", errors.New("data store: pattern filter requires a string")
		}
		escape := ` ESCAPE '\'`
		if s.store.mysql {
			escape = ""
		}
		if filter.Operator == database.ContainsFold {
			value = "%" + strings.NewReplacer("!", "!!", "%", "!%", "_", "!_").Replace(value) + "%"
			escape = ` ESCAPE '!'`
		}
		return "LOWER(" + field + ") LIKE LOWER(" + s.bind(value) + ")" + escape, nil
	default:
		return "", errors.New("data store: invalid filter operator")
	}
}

func records(rows database.Rows) []database.Record {
	result := make([]database.Record, 0, len(rows.Values))
	for _, row := range rows.Values {
		record := make(database.Record, len(rows.Fields))
		for i, field := range rows.Fields {
			record[field.Name] = row[i]
		}
		result = append(result, record)
	}
	return result
}

func (s *Store) sortOrder(table string, order []database.Order) (string, error) {
	if len(order) == 0 {
		return "", nil
	}
	clauses := make([]string, len(order))
	for i, item := range order {
		field, err := s.identifier(item.Field)
		if err != nil {
			return "", err
		}
		direction := " ASC"
		if item.Descending {
			direction = " DESC"
		}
		column := table + "." + field
		if item.Chronological {
			column = database.TimestampExpression(s.db, column)
		}
		clauses[i] = column + direction
		if item.NullsFirst && item.NullsLast {
			return "", errors.New("database: choose one null sort position")
		}
		if item.NullsFirst {
			if s.mysql {
				clauses[i] = "(" + column + " IS NOT NULL), " + clauses[i]
			} else {
				clauses[i] += " NULLS FIRST"
			}
		} else if item.NullsLast {
			if s.mysql {
				clauses[i] = "(" + column + " IS NULL), " + clauses[i]
			} else {
				clauses[i] += " NULLS LAST"
			}
		}
	}
	return " ORDER BY " + strings.Join(clauses, ", "), nil
}

// FindByID finds a record by the standard id column.
func (s *Store) FindByID(ctx context.Context, table string, id any) (database.Record, error) {
	return s.FindOne(ctx, table, []database.Condition{{Field: "id", Operator: database.Equal, Value: id}})
}

// FindOne finds the first matching record.
func (s *Store) FindOne(ctx context.Context, table string, where []database.Condition) (database.Record, error) {
	if len(where) == 0 {
		return nil, errors.New("data store: find one requires filters")
	}
	limit := 1
	rows, err := s.FindMany(ctx, table, database.FindOptions{Where: where, Limit: &limit})
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}

// FindMany reads projected records with optional filtering and pagination.
func (s *Store) FindMany(ctx context.Context, table string, options database.FindOptions) ([]database.Record, error) {
	quotedTable, err := s.tableIdentifier(table)
	if err != nil {
		return nil, err
	}
	columns, err := s.identifiers(options.Select)
	if err != nil {
		return nil, err
	}
	for _, field := range options.AsText {
		if !slices.Contains(options.Select, field) {
			return nil, errors.New("data store: text conversion requires a projected column")
		}
	}
	for i, field := range options.Select {
		if slices.Contains(options.AsText, field) {
			cast := "TEXT"
			if s.mysql {
				cast = "CHAR"
			}
			columns[i] = "CAST(" + columns[i] + " AS " + cast + ") AS " + columns[i]
		}
	}
	selectList := "*"
	if len(columns) > 0 {
		selectList = strings.Join(columns, ", ")
	}
	stmt := statement{store: s}
	where, err := stmt.where(options.Where, false)
	if err != nil {
		return nil, err
	}
	order, err := s.sortOrder(quotedTable, options.Order)
	if err != nil {
		return nil, err
	}
	if options.Offset < 0 || options.Limit != nil && *options.Limit < 0 {
		return nil, errors.New("data store: pagination bounds must be nonnegative")
	}
	if s.mysql && (options.Limit == nil || *options.Limit > mysqlMaxResults) {
		limit := mysqlMaxResults
		options.Limit = &limit
	}
	sql := "SELECT " + selectList + " FROM " + quotedTable + where + order
	if options.Limit != nil {
		sql += " LIMIT " + stmt.bind(*options.Limit)
	} else if options.Offset > 0 {
		sql += s.offsetWithoutLimit
	}
	if options.Offset > 0 {
		sql += " OFFSET " + stmt.bind(options.Offset)
	}
	executor := transaction.Executor(ctx, s.db)
	var jsonColumns map[string]bool
	if s.duckdb {
		jsonColumns, err = duckdbJSONColumns(ctx, executor, table)
		if err != nil {
			return nil, err
		}
		for _, field := range options.AsText {
			delete(jsonColumns, field)
		}
	}
	rows, err := executor.Query(ctx, sql, stmt.args...)
	if err != nil {
		return nil, err
	}
	if s.mysql {
		return mysqlReadRecords(ctx, executor, table, rows)
	}
	result := records(rows)
	return result, duckdbDecodeJSON(result, jsonColumns)
}

// Count counts records matching the filters.
func (s *Store) Count(ctx context.Context, table string, filters []database.Condition) (int64, error) {
	table, err := s.tableIdentifier(table)
	if err != nil {
		return 0, err
	}
	stmt := statement{store: s}
	where, err := stmt.where(filters, false)
	if err != nil {
		return 0, err
	}
	rows, err := transaction.Executor(ctx, s.db).Query(ctx, "SELECT COUNT(*) FROM "+table+where, stmt.args...)
	if err != nil {
		return 0, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		return 0, errors.New("data store: driver returned an invalid count row")
	}
	switch count := rows.Values[0][0].(type) {
	case int64:
		return count, nil
	case string:
		if number, err := strconv.ParseInt(count, 10, 64); err == nil {
			return number, nil
		}
	}
	return 0, errors.New("data store: driver returned an invalid count")
}

// Create inserts a record and returns the actual database row.
func (s *Store) Create(ctx context.Context, table string, data database.Record) (database.Mutation, error) {
	quotedTable, err := s.tableIdentifier(table)
	if err != nil {
		return database.Mutation{}, err
	}
	if s.mysql {
		return s.mysqlCreate(ctx, table, quotedTable, data)
	}
	if _, supplied := data["id"]; !supplied && s.needsGeneratedID != nil {
		generate, err := s.needsGeneratedID(ctx, transaction.Executor(ctx, s.db), table)
		if err != nil {
			return database.Mutation{}, err
		}
		if generate {
			id, err := uuid.NewRandom()
			if err != nil {
				return database.Mutation{}, err
			}
			withID := database.Record{"id": id.String()}
			maps.Copy(withID, data)
			data = withID
		}
	}
	stmt := statement{store: s}
	if s.duckdb {
		stmt.jsonColumns, err = duckdbJSONColumns(ctx, transaction.Executor(ctx, s.db), table)
		if err != nil {
			return database.Mutation{}, err
		}
		data, err = duckdbEncodeJSON(data, stmt.jsonColumns)
		if err != nil {
			return database.Mutation{}, err
		}
	}
	columns, values, err := stmt.values(data)
	if err != nil {
		return database.Mutation{}, err
	}
	sql := "INSERT INTO " + quotedTable + " DEFAULT VALUES"
	if len(columns) > 0 {
		sql = "INSERT INTO " + quotedTable + " (" + strings.Join(columns, ", ") + ") VALUES (" + strings.Join(values, ", ") + ")"
	}
	return s.returning(ctx, stmt, sql)
}

func (s *statement) values(record database.Record) ([]string, []string, error) {
	keys := slices.Sorted(maps.Keys(record))
	columns, err := s.store.identifiers(keys)
	if err != nil {
		return nil, nil, err
	}
	values := make([]string, len(keys))
	for i, key := range keys {
		values[i] = s.bind(record[key])
	}
	return columns, values, nil
}

// UpdateByID updates one row and returns it when present.
func (s *Store) UpdateByID(ctx context.Context, table string, id any, data database.Record) (database.Mutation, error) {
	if len(data) == 0 {
		row, err := s.FindByID(ctx, table, id)
		if err != nil || row == nil {
			return database.Mutation{}, err
		}
		return database.Mutation{Data: row, Affected: 1}, nil
	}
	where := []database.Condition{{Field: "id", Operator: database.Equal, Value: id}}
	sql, stmt, err := s.update(ctx, table, where, data)
	if err != nil {
		return database.Mutation{}, err
	}
	if s.mysql {
		if replacement := data["id"]; replacement != nil {
			id = replacement
		}
		return s.mysqlReadMutation(ctx, table, id, stmt, sql)
	}
	return s.returning(ctx, stmt, sql)
}

// UpdateMany updates a filtered set and returns its affected count.
func (s *Store) UpdateMany(ctx context.Context, table string, where []database.Condition, data database.Record) (database.Mutation, error) {
	sql, stmt, err := s.update(ctx, table, where, data)
	if err != nil {
		return database.Mutation{}, err
	}
	count, err := transaction.Executor(ctx, s.db).Exec(ctx, sql, stmt.args...)
	return database.Mutation{Affected: count}, err
}

func (s *Store) update(ctx context.Context, table string, where []database.Condition, data database.Record) (string, statement, error) {
	stmt := statement{store: s}
	quotedTable, err := s.tableIdentifier(table)
	if err != nil {
		return "", stmt, err
	}
	if s.mysql {
		data, err = mysqlCoerce(ctx, transaction.Executor(ctx, s.db), table, data)
		if err != nil {
			return "", stmt, err
		}
	}
	if s.duckdb {
		stmt.jsonColumns, err = duckdbJSONColumns(ctx, transaction.Executor(ctx, s.db), table)
		if err != nil {
			return "", stmt, err
		}
		data, err = duckdbEncodeJSON(data, stmt.jsonColumns)
		if err != nil {
			return "", stmt, err
		}
	}
	columns, values, err := stmt.values(data)
	if err != nil || len(columns) == 0 {
		return "", stmt, errors.New("data store: update must supply valid fields")
	}
	filter, err := stmt.where(where, true)
	if err != nil {
		return "", stmt, err
	}
	assignments := make([]string, len(columns))
	for i, field := range columns {
		assignments[i] = field + " = " + values[i]
	}
	return "UPDATE " + quotedTable + " SET " + strings.Join(assignments, ", ") + filter, stmt, nil
}

func (s *Store) returning(ctx context.Context, stmt statement, sql string) (database.Mutation, error) {
	rows, err := transaction.Executor(ctx, s.db).Query(ctx, sql+" RETURNING *", stmt.args...)
	if err != nil || len(rows.Values) == 0 {
		return database.Mutation{}, err
	}
	if len(rows.Values) != 1 {
		return database.Mutation{}, errors.New("data store: single-record operation returned multiple rows")
	}
	result := records(rows)
	if err := duckdbDecodeJSON(result, stmt.jsonColumns); err != nil {
		return database.Mutation{}, err
	}
	return database.Mutation{Affected: 1, Data: result[0]}, nil
}

// DeleteByID removes a row with the supplied id.
func (s *Store) DeleteByID(ctx context.Context, table string, id any) (database.Mutation, error) {
	return s.DeleteMany(ctx, table, []database.Condition{{Field: "id", Operator: database.Equal, Value: id}})
}

// DeleteMany removes a filtered set and returns its affected count.
func (s *Store) DeleteMany(ctx context.Context, table string, filters []database.Condition) (database.Mutation, error) {
	table, err := s.tableIdentifier(table)
	if err != nil {
		return database.Mutation{}, err
	}
	stmt := statement{store: s}
	where, err := stmt.where(filters, true)
	if err != nil {
		return database.Mutation{}, err
	}
	count, err := transaction.Executor(ctx, s.db).Exec(ctx, "DELETE FROM "+table+where, stmt.args...)
	return database.Mutation{Affected: count}, err
}
