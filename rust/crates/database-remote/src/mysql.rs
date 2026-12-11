use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};

use molecule_api::database::{Cell, Database, DatabaseError, Parameter, Row};
use molecule_api_sqlx::{InspectionAccess, InspectionOptions, Mysql};
use serde_json::{Value, json};

use crate::{
    ColumnSchema, DEFAULT_TIMEOUT_MS, ForeignKeySchema, IndexSchema, QueryColumn, QueryResult,
    RemoteDbError, RemoteDbType, RunQueryOptions, SchemaInfo, TableInfo, TableSchema, TableType,
    is_mutating,
};

/// Inspect MySQL metadata through a pool scoped by the application.
#[derive(Clone)]
pub struct MysqlRemote {
    pool: Arc<Mysql>,
    default_schema: String,
    access: InspectionAccess,
}

impl MysqlRemote {
    pub fn from_pool(pool: Mysql, default_schema: String) -> Self {
        Self {
            pool: Arc::new(pool),
            default_schema,
            access: InspectionAccess::ReadOnly,
        }
    }

    pub fn with_read_write(mut self) -> Self {
        self.access = InspectionAccess::ReadWrite;
        self
    }

    pub const fn engine_type(&self) -> RemoteDbType {
        RemoteDbType::Mysql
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
        if self.pool.is_closed() {
            return Err(RemoteDbError::NotConnected);
        }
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
        let types = output
            .result
            .fields
            .iter()
            .map(|field| (field.name.as_str(), field.data_type_id))
            .collect::<BTreeMap<_, _>>();
        let rows = output
            .result
            .rows
            .into_iter()
            .map(|row| {
                row.into_iter()
                    .map(|(name, value)| {
                        let code = types.get(name.as_str()).copied().flatten();
                        (name, query_value(value, code))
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
                    data_type: field.data_type_id.map(|code| code.to_string()),
                })
                .collect(),
            row_count: output.result.row_count.unwrap_or(rows.len() as u64),
            execution_time_ms: u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX),
            rows,
            truncated: output.truncated,
        })
    }

    pub async fn list_schemas(&self) -> Result<Vec<SchemaInfo>, RemoteDbError> {
        self.catalog(
            "SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA
             WHERE SCHEMA_NAME NOT IN ('mysql','information_schema','performance_schema','sys')
             ORDER BY SCHEMA_NAME",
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
            "SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, TABLE_TYPE AS table_type
             FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
            &[Parameter::Text(schema.unwrap_or(&self.default_schema))],
        )
        .await?
        .iter()
        .map(|row| {
            Ok(TableInfo {
                schema: text(row, "table_schema")?.to_owned(),
                name: text(row, "table_name")?.to_owned(),
                kind: if text(row, "table_type")? == "VIEW" {
                    TableType::View
                } else {
                    TableType::Table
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
        let columns = self.catalog(
            "SELECT COLUMN_NAME AS column_name, COLUMN_TYPE AS column_type,
                    IS_NULLABLE AS is_nullable, COLUMN_DEFAULT AS column_default, COLUMN_KEY AS column_key
             FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
             ORDER BY ORDINAL_POSITION",
            &parameters,
        ).await?;
        if columns.is_empty() {
            return Err(RemoteDbError::TableNotFound);
        }
        let columns = columns
            .iter()
            .map(|row| {
                Ok(ColumnSchema {
                    name: text(row, "column_name")?.to_owned(),
                    data_type: text(row, "column_type")?.to_owned(),
                    nullable: text(row, "is_nullable")? == "YES",
                    primary_key: text(row, "column_key")? == "PRI",
                    default_value: row
                        .get("column_default")
                        .and_then(text_cell)
                        .map(str::to_owned),
                })
            })
            .collect::<Result<Vec<_>, RemoteDbError>>()?;

        let mut indexes = Vec::<IndexSchema>::new();
        for row in self
            .catalog(
                "SELECT INDEX_NAME AS index_name, COALESCE(COLUMN_NAME, EXPRESSION) AS column_name,
                    NON_UNIQUE AS non_unique
             FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
             ORDER BY INDEX_NAME, SEQ_IN_INDEX",
                &parameters,
            )
            .await?
        {
            let name = text(&row, "index_name")?.to_owned();
            let unique = matches!(
                row.get("non_unique"),
                Some(Cell::Integer(0) | Cell::Boolean(false))
            );
            if indexes.last().is_none_or(|index| index.name != name) {
                indexes.push(IndexSchema {
                    name,
                    columns: Vec::new(),
                    unique,
                });
            }
            indexes
                .last_mut()
                .expect("an index group exists")
                .columns
                .push(text(&row, "column_name")?.to_owned());
        }

        let mut foreign_keys = Vec::<ForeignKeySchema>::new();
        for row in self.catalog(
            "SELECT CONSTRAINT_NAME AS constraint_name, COLUMN_NAME AS column_name,
                    REFERENCED_TABLE_SCHEMA AS foreign_schema, REFERENCED_TABLE_NAME AS foreign_table,
                    REFERENCED_COLUMN_NAME AS foreign_column
             FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
             AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION",
            &parameters,
        ).await? {
            let name = text(&row, "constraint_name")?.to_owned();
            let referenced_schema = Some(text(&row, "foreign_schema")?.to_owned());
            let referenced_table = text(&row, "foreign_table")?.to_owned();
            if foreign_keys.last().is_none_or(|key| key.name != name) {
                foreign_keys.push(ForeignKeySchema {
                    name, columns: Vec::new(), referenced_schema, referenced_table, referenced_columns: Vec::new(),
                });
            }
            let entry = foreign_keys.last_mut().expect("a foreign key group exists");
            entry.columns.push(text(&row, "column_name")?.to_owned());
            entry.referenced_columns.push(text(&row, "foreign_column")?.to_owned());
        }

        Ok(TableSchema {
            schema: schema.to_owned(),
            name: table.to_owned(),
            columns,
            indexes,
            foreign_keys,
        })
    }

    async fn catalog(
        &self,
        sql: &str,
        parameters: &[Parameter<'_>],
    ) -> Result<Vec<Row>, RemoteDbError> {
        if self.pool.is_closed() {
            return Err(RemoteDbError::NotConnected);
        }
        tokio::time::timeout(
            Duration::from_millis(DEFAULT_TIMEOUT_MS),
            self.pool.query(sql, parameters),
        )
        .await
        .map_err(|_| RemoteDbError::Timeout)?
        .map(|result| result.rows)
        .map_err(|error| self.query_error(&error))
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

fn query_value(cell: Cell, code: Option<u32>) -> Value {
    match cell {
        Cell::Null => Value::Null,
        Cell::Boolean(flag) => json!(u8::from(flag)),
        Cell::Integer(value) => json!(value),
        Cell::Float(value) => json!(value),
        Cell::Bytes(value) => json!({"type":"Buffer","data":value}),
        Cell::Json(value) => value,
        Cell::Text(value) => match code {
            Some(8) => value
                .parse::<f64>()
                .map_or_else(|_| Value::String(value), |number| json!(number)),
            Some(10) => Value::String(format!("{value}T00:00:00.000Z")),
            Some(12) => Value::String(iso_datetime(value)),
            _ => Value::String(value),
        },
    }
}

fn iso_datetime(value: String) -> String {
    let Some((date, time)) = value.split_once(' ') else {
        return value;
    };
    let (time, fraction) = time.split_once('.').unwrap_or((time, ""));
    let millis = fraction.chars().chain(['0'; 3]).take(3).collect::<String>();
    format!("{date}T{time}.{millis}Z")
}

fn text<'a>(row: &'a Row, name: &str) -> Result<&'a str, RemoteDbError> {
    row.get(name)
        .and_then(text_cell)
        .ok_or(RemoteDbError::QueryFailed)
}

fn text_cell(value: &Cell) -> Option<&str> {
    match value {
        Cell::Text(value) => Some(value),
        Cell::Bytes(value) => std::str::from_utf8(value).ok(),
        _ => None,
    }
}
