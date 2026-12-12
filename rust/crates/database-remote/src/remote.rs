//! Unified polymorphic [`RemoteDb`] trait, [`RemoteValue`] / [`RemoteQueryResult`] representation,
//! and [`connect_remote`] dispatcher across PostgreSQL, MySQL, and SQLite.

use std::{
    collections::BTreeMap,
    future::Future,
    net::IpAddr,
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
};

use molecule_api::database::{Database, Parameter, ParameterType};
#[cfg(feature = "mysql")]
use molecule_api_sqlx::Mysql;
use molecule_api_sqlx::{FailureReporter, Postgres};
use serde::{Serialize, Serializer};
use serde_json::{Map, Value, json};

#[cfg(feature = "mysql")]
use crate::MysqlRemote;
use crate::{
    DEFAULT_POOL_SIZE, PostgresRemote, QueryColumn, QueryResult, RemoteDbError, RemoteDbType,
    RunQueryOptions, SchemaInfo, ServerEngine, ServerTarget, SqliteRemote, SqliteRoots,
    SqliteValue, TableInfo, TableSchema, TargetOptions, server_target,
    server_target_with_addresses,
};

/// Object-safe async result returned by [`RemoteDb`] operations.
pub type RemoteDbFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, RemoteDbError>> + Send + 'a>>;

/// Unified owned parameter and cell value spanning PostgreSQL, MySQL, and SQLite.
#[derive(Clone, Debug, PartialEq)]
pub enum RemoteValue {
    Null,
    Bool(bool),
    Integer(i64),
    Float(f64),
    Text(String),
    Bytes(Vec<u8>),
    Json(Value),
}

impl RemoteValue {
    /// Convert this value into its JSON representation matching TypeScript `@molecule/api-database-remote`.
    /// Binary values serialize in Node's `{ "type": "Buffer", "data": [...] }` shape.
    pub fn to_json(&self) -> Value {
        match self {
            Self::Null => Value::Null,
            Self::Bool(flag) => Value::Bool(*flag),
            Self::Integer(num) => json!(num),
            Self::Float(num) => json!(num),
            Self::Text(text) => Value::String(text.clone()),
            Self::Bytes(bytes) => json!({ "type": "Buffer", "data": bytes }),
            Self::Json(value) => value.clone(),
        }
    }

    /// Normalize a JSON cell value returned by a driver into a [`RemoteValue`].
    /// Recognizes Node `{ "type": "Buffer", "data": [u8, ...] }` objects as [`RemoteValue::Bytes`].
    pub fn from_json(value: Value) -> Self {
        match value {
            Value::Null => Self::Null,
            Value::Bool(flag) => Self::Bool(flag),
            Value::Number(num) => {
                if let Some(int) = num.as_i64() {
                    Self::Integer(int)
                } else if let Some(float) = num.as_f64() {
                    Self::Float(float)
                } else {
                    Self::Text(num.to_string())
                }
            }
            Value::String(text) => Self::Text(text),
            Value::Object(ref map) if is_buffer_json(map) => {
                let bytes = map["data"]
                    .as_array()
                    .expect("validated buffer array")
                    .iter()
                    .map(|item| item.as_u64().expect("validated byte") as u8)
                    .collect();
                Self::Bytes(bytes)
            }
            other => Self::Json(other),
        }
    }

    /// Borrow this value as a SQLx [`Parameter`] for PostgreSQL or MySQL queries.
    pub fn as_parameter(&self) -> Parameter<'_> {
        match self {
            Self::Null => Parameter::Null(ParameterType::Text),
            Self::Bool(flag) => Parameter::Boolean(*flag),
            Self::Integer(num) => Parameter::Integer(*num),
            Self::Float(num) => Parameter::Float(*num),
            Self::Text(text) => Parameter::Text(text.as_str()),
            Self::Bytes(bytes) => Parameter::Bytes(bytes.as_slice()),
            Self::Json(value) => Parameter::Json(value),
        }
    }

    /// Convert this value into a [`SqliteValue`] for SQLite queries.
    pub fn to_sqlite_value(&self) -> SqliteValue {
        match self {
            Self::Null => SqliteValue::Null,
            Self::Bool(flag) => SqliteValue::Integer(i64::from(*flag)),
            Self::Integer(num) => SqliteValue::Integer(*num),
            Self::Float(num) => SqliteValue::Real(*num),
            Self::Text(text) => SqliteValue::Text(text.clone()),
            Self::Bytes(bytes) => SqliteValue::Blob(bytes.clone()),
            Self::Json(value) => SqliteValue::Text(value.to_string()),
        }
    }
}

impl Serialize for RemoteValue {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.to_json().serialize(serializer)
    }
}

impl From<bool> for RemoteValue {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl From<i64> for RemoteValue {
    fn from(value: i64) -> Self {
        Self::Integer(value)
    }
}

impl From<i32> for RemoteValue {
    fn from(value: i32) -> Self {
        Self::Integer(i64::from(value))
    }
}

impl From<f64> for RemoteValue {
    fn from(value: f64) -> Self {
        Self::Float(value)
    }
}

impl From<String> for RemoteValue {
    fn from(value: String) -> Self {
        Self::Text(value)
    }
}

impl From<&str> for RemoteValue {
    fn from(value: &str) -> Self {
        Self::Text(value.to_owned())
    }
}

impl From<Vec<u8>> for RemoteValue {
    fn from(value: Vec<u8>) -> Self {
        Self::Bytes(value)
    }
}

impl From<&[u8]> for RemoteValue {
    fn from(value: &[u8]) -> Self {
        Self::Bytes(value.to_vec())
    }
}

impl From<Value> for RemoteValue {
    fn from(value: Value) -> Self {
        Self::from_json(value)
    }
}

fn is_buffer_json(map: &Map<String, Value>) -> bool {
    if map.len() != 2 {
        return false;
    }
    if map.get("type").and_then(Value::as_str) != Some("Buffer") {
        return false;
    }
    let Some(items) = map.get("data").and_then(Value::as_array) else {
        return false;
    };
    items
        .iter()
        .all(|item| item.as_u64().is_some_and(|byte| byte <= u64::from(u8::MAX)))
}

/// One row keyed by column name with unified [`RemoteValue`] cells.
pub type RemoteRow = BTreeMap<String, RemoteValue>;

/// Normalized result of [`RemoteDb::run_query`] across PostgreSQL, MySQL, and SQLite.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteQueryResult {
    pub columns: Vec<QueryColumn>,
    pub rows: Vec<RemoteRow>,
    pub row_count: u64,
    pub execution_time_ms: u64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

impl From<QueryResult> for RemoteQueryResult {
    fn from(result: QueryResult) -> Self {
        let rows = result
            .rows
            .into_iter()
            .map(|row| {
                row.into_iter()
                    .map(|(column, value)| (column, RemoteValue::from_json(value)))
                    .collect()
            })
            .collect();
        Self {
            columns: result.columns,
            rows,
            row_count: result.row_count,
            execution_time_ms: result.execution_time_ms,
            truncated: result.truncated,
        }
    }
}

impl From<RemoteQueryResult> for QueryResult {
    fn from(result: RemoteQueryResult) -> Self {
        let rows = result
            .rows
            .into_iter()
            .map(|row| {
                row.into_iter()
                    .map(|(column, value)| (column, value.to_json()))
                    .collect()
            })
            .collect();
        Self {
            columns: result.columns,
            rows,
            row_count: result.row_count,
            execution_time_ms: result.execution_time_ms,
            truncated: result.truncated,
        }
    }
}

/// Polymorphic remote database handle matching TypeScript `@molecule/api-database-remote`'s `RemoteDb`.
pub trait RemoteDb: Send + Sync {
    /// Engine type the connection was opened with.
    fn engine_type(&self) -> RemoteDbType;

    /// `true` if the connection was opened with `readonly: true`.
    fn readonly(&self) -> bool;

    /// List user-visible schemas (Postgres) / databases (MySQL) / `["main"]` (SQLite).
    fn list_schemas(&self) -> RemoteDbFuture<'_, Vec<SchemaInfo>>;

    /// List tables and views in a schema (or default schema when `None`).
    fn list_tables<'a>(&'a self, schema: Option<&'a str>) -> RemoteDbFuture<'a, Vec<TableInfo>>;

    /// Inspect a single table's columns, indexes, and foreign keys.
    fn describe_table<'a>(
        &'a self,
        schema: &'a str,
        table: &'a str,
    ) -> RemoteDbFuture<'a, TableSchema>;

    /// Execute a parameterized SQL query using unified [`RemoteValue`] parameters and results.
    fn run_query<'a>(
        &'a self,
        sql: &'a str,
        params: &'a [RemoteValue],
        options: RunQueryOptions,
    ) -> RemoteDbFuture<'a, RemoteQueryResult>;

    /// Close the connection / pool. Idempotent.
    fn disconnect(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;
}

impl RemoteDb for SqliteRemote {
    fn engine_type(&self) -> RemoteDbType {
        SqliteRemote::engine_type(self)
    }

    fn readonly(&self) -> bool {
        SqliteRemote::readonly(self)
    }

    fn list_schemas(&self) -> RemoteDbFuture<'_, Vec<SchemaInfo>> {
        Box::pin(SqliteRemote::list_schemas(self))
    }

    fn list_tables<'a>(&'a self, schema: Option<&'a str>) -> RemoteDbFuture<'a, Vec<TableInfo>> {
        Box::pin(SqliteRemote::list_tables(self, schema))
    }

    fn describe_table<'a>(
        &'a self,
        schema: &'a str,
        table: &'a str,
    ) -> RemoteDbFuture<'a, TableSchema> {
        Box::pin(SqliteRemote::describe_table(self, schema, table))
    }

    fn run_query<'a>(
        &'a self,
        sql: &'a str,
        params: &'a [RemoteValue],
        options: RunQueryOptions,
    ) -> RemoteDbFuture<'a, RemoteQueryResult> {
        let converted = params
            .iter()
            .map(RemoteValue::to_sqlite_value)
            .collect::<Vec<_>>();
        Box::pin(async move {
            SqliteRemote::run_query(self, sql, converted, options)
                .await
                .map(RemoteQueryResult::from)
        })
    }

    fn disconnect(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(SqliteRemote::disconnect(self))
    }
}

impl RemoteDb for PostgresRemote {
    fn engine_type(&self) -> RemoteDbType {
        PostgresRemote::engine_type(self)
    }

    fn readonly(&self) -> bool {
        PostgresRemote::readonly(self)
    }

    fn list_schemas(&self) -> RemoteDbFuture<'_, Vec<SchemaInfo>> {
        Box::pin(PostgresRemote::list_schemas(self))
    }

    fn list_tables<'a>(&'a self, schema: Option<&'a str>) -> RemoteDbFuture<'a, Vec<TableInfo>> {
        Box::pin(PostgresRemote::list_tables(self, schema))
    }

    fn describe_table<'a>(
        &'a self,
        schema: &'a str,
        table: &'a str,
    ) -> RemoteDbFuture<'a, TableSchema> {
        Box::pin(PostgresRemote::describe_table(self, schema, table))
    }

    fn run_query<'a>(
        &'a self,
        sql: &'a str,
        params: &'a [RemoteValue],
        options: RunQueryOptions,
    ) -> RemoteDbFuture<'a, RemoteQueryResult> {
        Box::pin(async move {
            let bound = params
                .iter()
                .map(RemoteValue::as_parameter)
                .collect::<Vec<_>>();
            PostgresRemote::run_query(self, sql, &bound, options)
                .await
                .map(RemoteQueryResult::from)
        })
    }

    fn disconnect(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(PostgresRemote::disconnect(self))
    }
}

#[cfg(feature = "mysql")]
impl RemoteDb for MysqlRemote {
    fn engine_type(&self) -> RemoteDbType {
        MysqlRemote::engine_type(self)
    }

    fn readonly(&self) -> bool {
        MysqlRemote::readonly(self)
    }

    fn list_schemas(&self) -> RemoteDbFuture<'_, Vec<SchemaInfo>> {
        Box::pin(MysqlRemote::list_schemas(self))
    }

    fn list_tables<'a>(&'a self, schema: Option<&'a str>) -> RemoteDbFuture<'a, Vec<TableInfo>> {
        Box::pin(MysqlRemote::list_tables(self, schema))
    }

    fn describe_table<'a>(
        &'a self,
        schema: &'a str,
        table: &'a str,
    ) -> RemoteDbFuture<'a, TableSchema> {
        Box::pin(MysqlRemote::describe_table(self, schema, table))
    }

    fn run_query<'a>(
        &'a self,
        sql: &'a str,
        params: &'a [RemoteValue],
        options: RunQueryOptions,
    ) -> RemoteDbFuture<'a, RemoteQueryResult> {
        Box::pin(async move {
            let bound = params
                .iter()
                .map(RemoteValue::as_parameter)
                .collect::<Vec<_>>();
            MysqlRemote::run_query(self, sql, &bound, options)
                .await
                .map(RemoteQueryResult::from)
        })
    }

    fn disconnect(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(MysqlRemote::disconnect(self))
    }
}

/// Connection configuration and application security policy for [`connect_remote`].
#[derive(Clone, Debug)]
pub struct RemoteDbConfig {
    pub url: String,
    pub engine_type: RemoteDbType,
    pub readonly: bool,
    pub pool_size: u32,
    pub allow_private_networks: bool,
    pub sqlite_roots: SqliteRoots,
}

impl RemoteDbConfig {
    pub fn new(engine_type: RemoteDbType, url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            engine_type,
            readonly: false,
            pool_size: DEFAULT_POOL_SIZE,
            allow_private_networks: false,
            sqlite_roots: SqliteRoots::default(),
        }
    }

    pub fn with_readonly(mut self, readonly: bool) -> Self {
        self.readonly = readonly;
        self
    }

    pub fn with_pool_size(mut self, pool_size: u32) -> Self {
        self.pool_size = pool_size;
        self
    }

    pub fn with_allow_private_networks(mut self, allow: bool) -> Self {
        self.allow_private_networks = allow;
        self
    }

    pub fn with_sqlite_roots(mut self, roots: SqliteRoots) -> Self {
        self.sqlite_roots = roots;
        self
    }
}

pub type PostgresConnector = Arc<
    dyn Fn(ServerTarget, RemoteDbConfig) -> RemoteDbFuture<'static, Box<dyn RemoteDb>>
        + Send
        + Sync,
>;
pub type MysqlConnector = Arc<
    dyn Fn(ServerTarget, RemoteDbConfig) -> RemoteDbFuture<'static, Box<dyn RemoteDb>>
        + Send
        + Sync,
>;
pub type SqliteConnector =
    Arc<dyn Fn(PathBuf, bool) -> RemoteDbFuture<'static, Box<dyn RemoteDb>> + Send + Sync>;

/// Optional per-engine driver factories and DNS override matching TypeScript `ConnectRemoteHooks`.
#[derive(Clone, Default)]
pub struct ConnectRemoteHooks {
    pub postgres: Option<PostgresConnector>,
    pub mysql: Option<MysqlConnector>,
    pub sqlite: Option<SqliteConnector>,
    pub resolved_addresses: Option<Vec<IpAddr>>,
}

/// Connect to a user-supplied PostgreSQL, MySQL, or SQLite database through the unified
/// [`RemoteDb`] interface, enforcing SSRF target validation and SQLite root confinement.
pub async fn connect_remote(config: RemoteDbConfig) -> Result<Box<dyn RemoteDb>, RemoteDbError> {
    connect_remote_with_hooks(config, ConnectRemoteHooks::default()).await
}

/// Connect using caller-supplied resolved IP addresses for deterministic SSRF and dispatch checks.
pub async fn connect_remote_with_addresses(
    config: RemoteDbConfig,
    resolved_ips: Vec<IpAddr>,
) -> Result<Box<dyn RemoteDb>, RemoteDbError> {
    connect_remote_with_hooks(
        config,
        ConnectRemoteHooks {
            resolved_addresses: Some(resolved_ips),
            ..ConnectRemoteHooks::default()
        },
    )
    .await
}

/// Connect with optional driver factory hooks and DNS override (matching TypeScript `connectRemote`).
pub async fn connect_remote_with_hooks(
    config: RemoteDbConfig,
    hooks: ConnectRemoteHooks,
) -> Result<Box<dyn RemoteDb>, RemoteDbError> {
    if config.url.trim().is_empty() || config.pool_size == 0 {
        return Err(RemoteDbError::InvalidConfig);
    }

    match config.engine_type {
        RemoteDbType::Sqlite => {
            let trimmed = config.url.trim();
            let resolved = if trimmed == ":memory:" {
                PathBuf::from(":memory:")
            } else {
                config.sqlite_roots.resolve(Path::new(trimmed))?
            };
            if let Some(connector) = hooks.sqlite {
                return connector(resolved, config.readonly).await;
            }
            let db = SqliteRemote::connect(trimmed, config.readonly, &config.sqlite_roots).await?;
            Ok(Box::new(db))
        }
        RemoteDbType::Postgresql => {
            let target = resolve_server_target(
                &config.url,
                ServerEngine::Postgresql,
                config.allow_private_networks,
                hooks.resolved_addresses,
            )
            .await?;
            if let Some(connector) = hooks.postgres {
                return connector(target, config).await;
            }
            let db_cfg = target.to_postgres_database_config(config.pool_size);
            let pool = Postgres::open_config(db_cfg, FailureReporter::default())
                .await
                .map_err(|_| RemoteDbError::ConnectionFailed)?;
            if pool.query("SELECT 1", &[]).await.is_err() {
                pool.close().await;
                return Err(RemoteDbError::ConnectionFailed);
            }
            Ok(Box::new(PostgresRemote::from_pool(pool, config.readonly)))
        }
        RemoteDbType::Mysql => {
            let target = resolve_server_target(
                &config.url,
                ServerEngine::Mysql,
                config.allow_private_networks,
                hooks.resolved_addresses,
            )
            .await?;
            if let Some(connector) = hooks.mysql {
                return connector(target, config).await;
            }
            connect_mysql_driver(target, config).await
        }
    }
}

async fn resolve_server_target(
    url: &str,
    engine: ServerEngine,
    allow_private_networks: bool,
    resolved_addresses: Option<Vec<IpAddr>>,
) -> Result<ServerTarget, RemoteDbError> {
    let options = TargetOptions {
        allow_private_networks,
    };
    match resolved_addresses {
        Some(ips) => server_target_with_addresses(url, engine, ips, options),
        None => server_target(url, engine, options).await,
    }
}

#[cfg(feature = "mysql")]
async fn connect_mysql_driver(
    target: ServerTarget,
    config: RemoteDbConfig,
) -> Result<Box<dyn RemoteDb>, RemoteDbError> {
    let db_cfg = target.to_mysql_database_config(config.pool_size);
    let pool = Mysql::open_config(db_cfg, FailureReporter::default())
        .await
        .map_err(|_| RemoteDbError::ConnectionFailed)?;
    if pool.query("SELECT 1", &[]).await.is_err() {
        pool.close().await;
        return Err(RemoteDbError::ConnectionFailed);
    }
    let remote = MysqlRemote::from_pool(pool, target.database);
    let remote = if config.readonly {
        remote
    } else {
        remote.with_read_write()
    };
    Ok(Box::new(remote))
}

#[cfg(not(feature = "mysql"))]
async fn connect_mysql_driver(
    _target: ServerTarget,
    _config: RemoteDbConfig,
) -> Result<Box<dyn RemoteDb>, RemoteDbError> {
    Err(RemoteDbError::DriverNotInstalled)
}
