use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};

use molecule_api::database::{Cell, Database, DatabaseError, Field, Parameter, Row};
use molecule_api_sqlx::{InspectionAccess, InspectionOptions, Postgres};
use serde_json::{Value, json};

use crate::{
    ColumnSchema, DEFAULT_TIMEOUT_MS, ForeignKeySchema, IndexSchema, QueryColumn, QueryResult,
    RemoteDbError, RemoteDbType, RunQueryOptions, SchemaInfo, TableInfo, TableSchema, TableType,
    is_mutating,
};

/// A dedicated PostgreSQL inspection pool supplied by the application.
/// An application must validate external server addresses before connecting.
#[derive(Clone)]
pub struct PostgresRemote {
    pool: Arc<Postgres>,
    access: InspectionAccess,
}

impl PostgresRemote {
    pub fn from_pool(pool: Postgres, readonly: bool) -> Self {
        Self {
            pool: Arc::new(pool),
            access: if readonly {
                InspectionAccess::ReadOnly
            } else {
                InspectionAccess::ReadWrite
            },
        }
    }

    pub const fn engine_type(&self) -> RemoteDbType {
        RemoteDbType::Postgresql
    }

    pub fn readonly(&self) -> bool {
        self.access == InspectionAccess::ReadOnly
    }

    pub async fn disconnect(&self) {
        self.pool.close().await;
    }

    pub async fn run_query(
        &self,
        sql: &str,
        parameters: &[Parameter<'_>],
        options: RunQueryOptions,
    ) -> Result<QueryResult, RemoteDbError> {
        self.ensure_connected()?;
        if self.readonly() && is_mutating(sql) {
            return Err(RemoteDbError::ReadonlyViolation);
        }
        let start = Instant::now();
        let output = self
            .pool
            .inspect(
                sql,
                parameters,
                InspectionOptions {
                    access: self.access,
                    timeout: Duration::from_millis(options.timeout_ms),
                    max_rows: options.max_rows,
                },
            )
            .await
            .map_err(|error| self.query_error(&error))?;
        let fields: BTreeMap<_, _> = output
            .result
            .fields
            .iter()
            .map(|field| (field.name.as_str(), field))
            .collect();
        let rows = output
            .result
            .rows
            .into_iter()
            .map(|row| {
                row.into_iter()
                    .map(|(name, cell)| {
                        let oid = fields.get(name.as_str()).copied();
                        (name, query_value(cell, oid))
                    })
                    .collect()
            })
            .collect::<Vec<_>>();
        Ok(QueryResult {
            columns: output
                .result
                .fields
                .into_iter()
                .map(|field| QueryColumn {
                    name: field.name,
                    data_type: field.data_type_id.map(|oid| oid.to_string()),
                })
                .collect(),
            row_count: output.result.row_count.unwrap_or(rows.len() as u64),
            rows,
            execution_time_ms: u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX),
            truncated: output.truncated,
        })
    }

    pub async fn list_schemas(&self) -> Result<Vec<SchemaInfo>, RemoteDbError> {
        self.catalog(
            "SELECT nspname::text AS name FROM pg_catalog.pg_namespace
             WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
             AND nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%'
             ORDER BY nspname",
            &[],
        )
        .await?
        .iter()
        .map(|row| {
            Ok(SchemaInfo {
                name: text(row, "name")?.to_owned(),
            })
        })
        .collect()
    }

    pub async fn list_tables(&self, schema: Option<&str>) -> Result<Vec<TableInfo>, RemoteDbError> {
        self.catalog(
            "SELECT table_schema, table_name, table_type FROM information_schema.tables
             WHERE table_schema = $1 ORDER BY table_name",
            &[Parameter::Text(schema.unwrap_or("public"))],
        )
        .await?
        .iter()
        .map(|row| {
            Ok(TableInfo {
                schema: text(row, "table_schema")?.to_owned(),
                name: text(row, "table_name")?.to_owned(),
                kind: match text(row, "table_type")? {
                    "VIEW" => TableType::View,
                    _ => TableType::Table,
                },
            })
        })
        .collect()
    }

    pub async fn describe_table(
        &self,
        schema: &str,
        table: &str,
    ) -> Result<TableSchema, RemoteDbError> {
        let parameters = [Parameter::Text(schema), Parameter::Text(table)];
        let present = self.catalog(
            "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2",
            &parameters,
        ).await?;
        if present.is_empty() {
            return Err(RemoteDbError::TableNotFound);
        }

        let columns = self
            .catalog(COLUMNS, &parameters)
            .await?
            .iter()
            .map(|row| {
                let mut data_type = text(row, "data_type")?.to_owned();
                if let Some(Cell::Integer(length)) = row.get("character_maximum_length") {
                    data_type.push_str(&format!("({length})"));
                }
                Ok(ColumnSchema {
                    name: text(row, "column_name")?.to_owned(),
                    data_type,
                    nullable: text(row, "is_nullable")? == "YES",
                    primary_key: boolean(row, "primary_key")?,
                    default_value: match row.get("column_default") {
                        Some(Cell::Text(value)) => Some(value.clone()),
                        _ => None,
                    },
                })
            })
            .collect::<Result<_, RemoteDbError>>()?;

        let mut indexes = BTreeMap::<String, IndexSchema>::new();
        for row in &self.catalog(INDEXES, &parameters).await? {
            let name = text(row, "index_name")?.to_owned();
            let unique = boolean(row, "is_unique")?;
            indexes
                .entry(name.clone())
                .or_insert_with(|| IndexSchema {
                    name,
                    columns: Vec::new(),
                    unique,
                })
                .columns
                .push(text(row, "column_name")?.to_owned());
        }

        let mut foreign_keys = BTreeMap::<String, ForeignKeySchema>::new();
        for row in &self.catalog(FOREIGN_KEYS, &parameters).await? {
            let name = text(row, "constraint_name")?.to_owned();
            let referenced_schema = Some(text(row, "foreign_schema")?.to_owned());
            let referenced_table = text(row, "foreign_table")?.to_owned();
            let entry = foreign_keys
                .entry(name.clone())
                .or_insert_with(|| ForeignKeySchema {
                    name,
                    columns: Vec::new(),
                    referenced_schema,
                    referenced_table,
                    referenced_columns: Vec::new(),
                });
            entry.columns.push(text(row, "column_name")?.to_owned());
            entry
                .referenced_columns
                .push(text(row, "foreign_column")?.to_owned());
        }

        Ok(TableSchema {
            schema: schema.to_owned(),
            name: table.to_owned(),
            columns,
            indexes: indexes.into_values().collect(),
            foreign_keys: foreign_keys.into_values().collect(),
        })
    }

    async fn catalog(
        &self,
        sql: &str,
        parameters: &[Parameter<'_>],
    ) -> Result<Vec<Row>, RemoteDbError> {
        self.ensure_connected()?;
        tokio::time::timeout(
            Duration::from_millis(DEFAULT_TIMEOUT_MS),
            self.pool.query(sql, parameters),
        )
        .await
        .map_err(|_| RemoteDbError::Timeout)?
        .map(|result| result.rows)
        .map_err(|error| self.query_error(&error))
    }

    fn ensure_connected(&self) -> Result<(), RemoteDbError> {
        if self.pool.is_closed() {
            Err(RemoteDbError::NotConnected)
        } else {
            Ok(())
        }
    }

    fn query_error(&self, error: &DatabaseError) -> RemoteDbError {
        match error.code() {
            Some("25006") if self.readonly() => RemoteDbError::ReadonlyViolation,
            Some("57014") => RemoteDbError::Timeout,
            _ if self.pool.is_closed() => RemoteDbError::NotConnected,
            _ => RemoteDbError::QueryFailed,
        }
    }
}

fn text<'a>(row: &'a Row, name: &str) -> Result<&'a str, RemoteDbError> {
    match row.get(name) {
        Some(Cell::Text(value)) => Ok(value),
        _ => Err(RemoteDbError::QueryFailed),
    }
}

fn boolean(row: &Row, name: &str) -> Result<bool, RemoteDbError> {
    match row.get(name) {
        Some(Cell::Boolean(value)) => Ok(*value),
        _ => Err(RemoteDbError::QueryFailed),
    }
}

fn query_value(cell: Cell, field: Option<&Field>) -> Value {
    match cell {
        Cell::Null => Value::Null,
        Cell::Boolean(value) => Value::Bool(value),
        Cell::Integer(value) if field.is_some_and(Field::is_postgres_int8) => {
            Value::String(value.to_string())
        }
        Cell::Integer(value) => json!(value),
        Cell::Float(value) => json!(value),
        Cell::Text(value) => Value::String(value),
        Cell::Bytes(data) => json!({ "type": "Buffer", "data": data }),
        Cell::Json(value) => value,
    }
}

const COLUMNS: &str = "SELECT c.column_name, c.data_type, c.is_nullable, c.column_default,
        c.character_maximum_length, EXISTS (
            SELECT 1 FROM information_schema.table_constraints t
            JOIN information_schema.key_column_usage k
              USING (constraint_catalog, constraint_schema, constraint_name, table_catalog, table_schema, table_name)
            WHERE t.table_schema = c.table_schema AND t.table_name = c.table_name
              AND t.constraint_type = 'PRIMARY KEY' AND k.column_name = c.column_name
        ) AS primary_key
    FROM information_schema.columns c
    WHERE c.table_schema = $1 AND c.table_name = $2 ORDER BY c.ordinal_position";

const INDEXES: &str =
    "SELECT i.relname AS index_name, a.attname AS column_name, ix.indisunique AS is_unique
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_index ix ON ix.indrelid = t.oid
    JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ordinal) ON TRUE
    JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
    WHERE n.nspname = $1 AND t.relname = $2 ORDER BY i.relname, k.ordinal";

const FOREIGN_KEYS: &str = "SELECT c.conname AS constraint_name, a.attname AS column_name,
        fn.nspname AS foreign_schema, ft.relname AS foreign_table, fa.attname AS foreign_column
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_catalog.pg_class ft ON ft.oid = c.confrelid
    JOIN pg_catalog.pg_namespace fn ON fn.oid = ft.relnamespace
    JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(attnum, foreign_attnum, ordinal) ON TRUE
    JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
    JOIN pg_catalog.pg_attribute fa ON fa.attrelid = ft.oid AND fa.attnum = k.foreign_attnum
    WHERE c.contype = 'f' AND n.nspname = $1 AND t.relname = $2 ORDER BY c.conname, k.ordinal";
