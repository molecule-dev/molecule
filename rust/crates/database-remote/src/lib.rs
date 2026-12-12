//! Typed inspection of explicitly registered databases.

mod keywords;
#[cfg(feature = "mysql")]
mod mysql;
mod postgres;
mod remote;
mod sqlite;
mod target;

pub use keywords::is_mutating;
pub use molecule_api::database::{
    Parameter as PostgresParameter, ParameterType as PostgresParameterType,
};
#[cfg(feature = "mysql")]
pub use mysql::MysqlRemote;
pub use postgres::PostgresRemote;
pub use remote::{
    ConnectRemoteHooks, MysqlConnector, PostgresConnector, RemoteDb, RemoteDbConfig,
    RemoteDbFuture, RemoteQueryResult, RemoteRow, RemoteValue, SqliteConnector, connect_remote,
    connect_remote_with_addresses, connect_remote_with_hooks,
};
pub use rusqlite::types::Value as SqliteValue;
pub use sqlite::{SqliteRemote, SqliteRoots};
pub use target::{
    ServerEngine, ServerTarget, TargetOptions, parse_mysql_database, server_target,
    server_target_with_addresses,
};

use serde::Serialize;
use serde_json::{Map, Value};
use thiserror::Error;

pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const DEFAULT_MAX_ROWS: usize = 1_000;
pub const DEFAULT_POOL_SIZE: u32 = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RemoteDbType {
    Postgresql,
    Mysql,
    Sqlite,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum RemoteDbError {
    #[error("the database connection could not be opened")]
    ConnectionFailed,
    #[error("the database driver is not installed")]
    DriverNotInstalled,
    #[error("the database configuration is invalid")]
    InvalidConfig,
    #[error("the database is disconnected")]
    NotConnected,
    #[error("the database query failed")]
    QueryFailed,
    #[error("a readonly connection refused a mutating query")]
    ReadonlyViolation,
    #[error("the database target was refused by security policy")]
    RefusedTarget,
    #[error("the database table does not exist")]
    TableNotFound,
    #[error("the database query reached its time limit")]
    Timeout,
    #[error("the requested database type is not supported")]
    UnsupportedType,
}

impl RemoteDbError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::ConnectionFailed => "connection-failed",
            Self::DriverNotInstalled => "driver-not-installed",
            Self::InvalidConfig => "invalid-config",
            Self::NotConnected => "not-connected",
            Self::QueryFailed => "query-failed",
            Self::ReadonlyViolation => "readonly-violation",
            Self::RefusedTarget => "refused-target",
            Self::TableNotFound => "table-not-found",
            Self::Timeout => "timeout",
            Self::UnsupportedType => "unsupported-type",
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
            timeout_ms: DEFAULT_TIMEOUT_MS,
            max_rows: DEFAULT_MAX_ROWS,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryColumn {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_type: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResult {
    pub columns: Vec<QueryColumn>,
    pub rows: Vec<Map<String, Value>>,
    pub row_count: u64,
    pub execution_time_ms: u64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SchemaInfo {
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TableType {
    Table,
    View,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TableInfo {
    pub schema: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: TableType,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnSchema {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub primary_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct IndexSchema {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeySchema {
    pub name: String,
    pub columns: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub referenced_schema: Option<String>,
    pub referenced_table: String,
    pub referenced_columns: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableSchema {
    pub schema: String,
    pub name: String,
    pub columns: Vec<ColumnSchema>,
    pub indexes: Vec<IndexSchema>,
    pub foreign_keys: Vec<ForeignKeySchema>,
}
