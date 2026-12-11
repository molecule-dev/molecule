//! Typed inspection of explicitly registered databases.

#[cfg(feature = "mysql")]
mod mysql;
mod postgres;
mod sqlite;

pub use molecule_api::database::{
    Parameter as PostgresParameter, ParameterType as PostgresParameterType,
};
#[cfg(feature = "mysql")]
pub use mysql::MysqlRemote;
pub use postgres::PostgresRemote;
pub use rusqlite::types::Value as SqliteValue;
pub use sqlite::{SqliteRemote, SqliteRoots};

use serde::Serialize;
use serde_json::{Map, Value};
use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum RemoteDbError {
    #[error("the database connection could not be opened")]
    ConnectionFailed,
    #[error("the database configuration is invalid")]
    InvalidConfig,
    #[error("the database is disconnected")]
    NotConnected,
    #[error("the database query failed")]
    QueryFailed,
    #[error("a readonly connection refused a mutating query")]
    ReadonlyViolation,
    #[error("the database table does not exist")]
    TableNotFound,
    #[error("the database query reached its time limit")]
    Timeout,
}

impl RemoteDbError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::ConnectionFailed => "connection-failed",
            Self::InvalidConfig => "invalid-config",
            Self::NotConnected => "not-connected",
            Self::QueryFailed => "query-failed",
            Self::ReadonlyViolation => "readonly-violation",
            Self::TableNotFound => "table-not-found",
            Self::Timeout => "timeout",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct RunQueryOptions {
    pub timeout_ms: u64,
    pub max_rows: usize,
}

impl Default for RunQueryOptions {
    fn default() -> Self {
        Self {
            timeout_ms: 30_000,
            max_rows: 1_000,
        }
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryColumn {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_type: Option<String>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResult {
    pub columns: Vec<QueryColumn>,
    pub rows: Vec<Map<String, Value>>,
    pub row_count: u64,
    pub execution_time_ms: u64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct SchemaInfo {
    pub name: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TableType {
    Table,
    View,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct TableInfo {
    pub schema: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: TableType,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnSchema {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub primary_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct IndexSchema {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeySchema {
    pub name: String,
    pub columns: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub referenced_schema: Option<String>,
    pub referenced_table: String,
    pub referenced_columns: Vec<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableSchema {
    pub schema: String,
    pub name: String,
    pub columns: Vec<ColumnSchema>,
    pub indexes: Vec<IndexSchema>,
    pub foreign_keys: Vec<ForeignKeySchema>,
}
