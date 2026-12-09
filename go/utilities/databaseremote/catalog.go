package databaseremote

import (
	"context"
	"database/sql"
)

type catalog struct {
	schemas string
	tables  string
	columns string
	indexes string
	keys    string
}

var catalogs = map[Engine]catalog{
	SQLite: {
		schemas: `SELECT 'main'`,
		tables: `SELECT ?, name, type FROM main.sqlite_schema
			WHERE type IN ('table', 'view') AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name`,
		columns: `SELECT name, type, NOT ("notnull" OR pk > 0 AND NOT EXISTS (
				SELECT 1 FROM pragma_index_list(?1, 'main') WHERE origin = 'pk')), pk > 0, dflt_value
			FROM pragma_table_info(?1, 'main')
			WHERE EXISTS (SELECT 1 FROM main.sqlite_schema WHERE name = ?1 AND type IN ('table', 'view')) ORDER BY cid`,
		indexes: `SELECT l.name, i.name, l."unique" FROM pragma_index_list(?1, 'main') l
			JOIN pragma_index_info(l.name, 'main') i WHERE i.name IS NOT NULL ORDER BY l.name, i.seqno`,
		keys: `SELECT 'fk_' || f.id, f."from", '', f."table",
			COALESCE(f."to", (SELECT p.name FROM pragma_table_info(f."table", 'main') p WHERE p.pk = f.seq + 1), '')
			FROM pragma_foreign_key_list(?1, 'main') f ORDER BY f.id, f.seq`,
	},
	PostgreSQL: {
		schemas: `SELECT nspname FROM pg_catalog.pg_namespace
			WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
			AND nspname !~ '^pg_(toast_)?temp_' ORDER BY nspname`,
		tables: `SELECT table_schema, table_name, CASE WHEN table_type = 'VIEW' THEN 'view' ELSE 'table' END
			FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name`,
		columns: `SELECT c.column_name,
			CASE WHEN c.character_maximum_length IS NULL THEN c.data_type
			ELSE c.data_type || '(' || c.character_maximum_length || ')' END,
			c.is_nullable = 'YES', EXISTS (
				SELECT 1 FROM information_schema.table_constraints ct JOIN information_schema.key_column_usage k
				ON ct.constraint_name = k.constraint_name AND ct.constraint_schema = k.constraint_schema
				AND ct.table_name = k.table_name AND ct.table_schema = k.table_schema
				WHERE ct.constraint_type = 'PRIMARY KEY' AND k.table_schema = c.table_schema
				AND k.table_name = c.table_name AND k.column_name = c.column_name), c.column_default
			FROM information_schema.columns c WHERE c.table_schema = $1 AND c.table_name = $2 ORDER BY c.ordinal_position`,
		indexes: `SELECT i.relname, a.attname, ix.indisunique FROM pg_catalog.pg_class t
			JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
			JOIN pg_catalog.pg_index ix ON ix.indrelid = t.oid
			JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
			JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY k(attnum, ord) ON k.ord <= ix.indnkeyatts
			JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
			WHERE n.nspname = $1 AND t.relname = $2 ORDER BY i.relname, k.ord`,
		keys: `SELECT f.conname, a.attname, rn.nspname, rt.relname, ra.attname
			FROM pg_catalog.pg_constraint f
			JOIN pg_catalog.pg_class t ON t.oid = f.conrelid
			JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
			JOIN pg_catalog.pg_class rt ON rt.oid = f.confrelid
			JOIN pg_catalog.pg_namespace rn ON rn.oid = rt.relnamespace
			JOIN LATERAL unnest(f.conkey, f.confkey) WITH ORDINALITY k(attnum, refnum, ord) ON true
			JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
			JOIN pg_catalog.pg_attribute ra ON ra.attrelid = rt.oid AND ra.attnum = k.refnum
			WHERE f.contype = 'f' AND n.nspname = $1 AND t.relname = $2 ORDER BY f.conname, k.ord`,
	},
	MySQL: {
		schemas: `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA
			WHERE SCHEMA_NAME NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys') ORDER BY SCHEMA_NAME`,
		tables: `SELECT TABLE_SCHEMA, TABLE_NAME, IF(TABLE_TYPE = 'VIEW', 'view', 'table')
			FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
		columns: `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE = 'YES', COLUMN_KEY = 'PRI', COLUMN_DEFAULT
			FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
		indexes: `SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE = 0 FROM information_schema.STATISTICS
			WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME IS NOT NULL ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
		keys: `SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
			FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
			AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`,
	},
}

func (db *handle) ListSchemas(ctx context.Context) ([]SchemaInfo, error) {
	return collect(ctx, db, catalogs[db.engine].schemas, nil, func(rows *sql.Rows) (SchemaInfo, error) {
		var schema SchemaInfo
		err := rows.Scan(&schema.Name)
		return schema, err
	})
}

func (db *handle) ListTables(ctx context.Context, schema string) ([]TableInfo, error) {
	if schema == "" || db.engine == SQLite {
		schema = db.database
	}
	return collect(ctx, db, catalogs[db.engine].tables, []any{schema}, func(rows *sql.Rows) (TableInfo, error) {
		var table TableInfo
		err := rows.Scan(&table.Schema, &table.Name, &table.Type)
		return table, err
	})
}

func (db *handle) DescribeTable(ctx context.Context, schema, table string) (TableSchema, error) {
	if db.closed.Load() {
		return TableSchema{}, &Error{NotConnected}
	}
	if schema == "" || db.engine == SQLite {
		schema = db.database
	}
	queries := catalogs[db.engine]
	args := []any{schema, table}
	if db.engine == SQLite {
		args = []any{table}
	}
	ctx, cancel := context.WithTimeout(ctx, defaultTimeout)
	defer cancel()
	columns, err := collect(ctx, db, queries.columns, args, func(rows *sql.Rows) (ColumnSchema, error) {
		var column ColumnSchema
		err := rows.Scan(&column.Name, &column.DataType, &column.Nullable, &column.PrimaryKey, &column.DefaultValue)
		return column, err
	})
	if err != nil {
		return TableSchema{}, err
	}
	if len(columns) == 0 {
		return TableSchema{}, &Error{TableNotFound}
	}
	indexes, err := collect(ctx, db, queries.indexes, args, func(rows *sql.Rows) (IndexSchema, error) {
		var index IndexSchema
		var column string
		err := rows.Scan(&index.Name, &column, &index.Unique)
		index.Columns = []string{column}
		return index, err
	})
	if err != nil {
		return TableSchema{}, err
	}
	keys, err := collect(ctx, db, queries.keys, args, func(rows *sql.Rows) (ForeignKeySchema, error) {
		var key ForeignKeySchema
		var column, reference string
		err := rows.Scan(&key.Name, &column, &key.ReferencedSchema, &key.ReferencedTable, &reference)
		key.Columns, key.ReferencedColumns = []string{column}, []string{reference}
		return key, err
	})
	if err != nil {
		return TableSchema{}, err
	}
	result := TableSchema{Schema: schema, Name: table, Columns: columns, Indexes: []IndexSchema{}, ForeignKeys: []ForeignKeySchema{}}
	for _, index := range indexes {
		previous := len(result.Indexes) - 1
		if previous >= 0 && result.Indexes[previous].Name == index.Name {
			result.Indexes[previous].Columns = append(result.Indexes[previous].Columns, index.Columns[0])
		} else {
			result.Indexes = append(result.Indexes, index)
		}
	}
	for _, key := range keys {
		previous := len(result.ForeignKeys) - 1
		if previous >= 0 && result.ForeignKeys[previous].Name == key.Name {
			keyGroup := &result.ForeignKeys[previous]
			keyGroup.Columns = append(keyGroup.Columns, key.Columns[0])
			keyGroup.ReferencedColumns = append(keyGroup.ReferencedColumns, key.ReferencedColumns[0])
		} else {
			result.ForeignKeys = append(result.ForeignKeys, key)
		}
	}
	return result, nil
}

func collect[T any](ctx context.Context, db *handle, query string, args []any, item func(*sql.Rows) (T, error)) ([]T, error) {
	if db.closed.Load() {
		return nil, &Error{NotConnected}
	}
	ctx, cancel := context.WithTimeout(ctx, defaultTimeout)
	defer cancel()
	rows, err := db.pool.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, db.queryError(ctx, err)
	}
	defer rows.Close()
	result := []T{}
	for rows.Next() {
		value, err := item(rows)
		if err != nil {
			return nil, db.queryError(ctx, err)
		}
		result = append(result, value)
	}
	if err := rows.Err(); err != nil {
		return nil, db.queryError(ctx, err)
	}
	return result, nil
}
