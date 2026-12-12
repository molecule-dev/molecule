//! Driver-independent queries and transaction ownership for API providers.

use std::collections::BTreeMap;
use std::error::Error;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};
use crate::i18n::{TranslateOptions, translate};

pub mod migration;
pub mod query_guards;
pub mod sql_compatibility;
pub mod sqlite_syntax;

/// The core database category.
pub const DATABASE: Category<dyn Database> = Category::new("database");

/// Pool utilization counters exposed by database pools when supported.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct PoolStats {
    pub total: usize,
    pub idle: usize,
    pub waiting: usize,
}

/// SSL/TLS settings for a database pool configuration.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(untagged)]
pub enum DatabaseSsl {
    Enabled(bool),
    Config {
        #[serde(
            rename = "rejectUnauthorized",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        reject_unauthorized: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ca: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cert: Option<String>,
    },
}

/// Portable connection and pool configuration matching `@molecule/api-database`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_string: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_timeout_millis: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_timeout_millis: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssl: Option<DatabaseSsl>,
}

/// Factory contract for database bond providers that construct pools from `DatabaseConfig`.
pub trait DatabaseProvider: Send + Sync {
    fn pool(&self) -> Arc<dyn Database>;
    fn create_pool(&self, config: DatabaseConfig) -> Result<Arc<dyn Database>, DatabaseError>;
}

/// Error returned when a required database pool bond is missing.
#[derive(Debug)]
pub struct DatabaseNotConfigured {
    message: String,
    cause: MissingBond,
}

impl DatabaseNotConfigured {
    pub fn cause(&self) -> &MissingBond {
        &self.cause
    }
}

impl fmt::Display for DatabaseNotConfigured {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl Error for DatabaseNotConfigured {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        Some(&self.cause)
    }
}

/// Register the application's bonded database pool.
pub fn set_pool(registry: &Registry, pool: Arc<dyn Database>) -> Result<(), AlreadyBonded> {
    registry.register(DATABASE, pool).map(|_| ())
}

/// Retrieve the application's bonded database pool or return a localized error.
pub fn get_pool(registry: &Registry) -> Result<Arc<dyn Database>, DatabaseNotConfigured> {
    registry.require(DATABASE).map_err(|cause| {
        let message = translate(
            registry,
            "database.error.noProvider",
            None,
            TranslateOptions {
                default_value: Some("Database pool not configured. Call setPool() first."),
                ..TranslateOptions::default()
            },
        );
        DatabaseNotConfigured { message, cause }
    })
}

/// Return whether a database pool is currently bonded.
pub fn has_pool(registry: &Registry) -> bool {
    registry.is_bonded(DATABASE)
}

/// Scoped accessor for the database pool bond in one application registry.
pub struct DatabaseClient<'a>(&'a Registry);

impl<'a> DatabaseClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(DATABASE);
        Self(registry)
    }

    pub fn set_pool(&self, pool: Arc<dyn Database>) -> Result<(), AlreadyBonded> {
        set_pool(self.0, pool)
    }

    pub fn get_pool(&self) -> Result<Arc<dyn Database>, DatabaseNotConfigured> {
        get_pool(self.0)
    }

    pub fn has_pool(&self) -> bool {
        has_pool(self.0)
    }

    pub async fn query(
        &self,
        text: &str,
        parameters: &[Parameter<'_>],
    ) -> Result<QueryResult, DatabaseError> {
        let pool = self
            .get_pool()
            .map_err(|err| DatabaseError::new(ErrorKind::Connection, None, Some(Box::new(err))))?;
        query_in_context(pool.as_ref(), text, parameters).await
    }

    pub async fn connect(&self) -> Result<Box<dyn Connection>, DatabaseError> {
        let pool = self
            .get_pool()
            .map_err(|err| DatabaseError::new(ErrorKind::Connection, None, Some(Box::new(err))))?;
        pool.connect().await
    }

    pub async fn end(&self) -> Result<(), DatabaseNotConfigured> {
        let pool = self.get_pool()?;
        pool.close().await;
        Ok(())
    }
}

/// SQL types supported by the portable bind API.
#[derive(Clone, Copy)]
pub enum ParameterType {
    Boolean,
    Integer,
    Float,
    Text,
    Bytes,
    Uuid,
    Date,
    Timestamp,
    Json,
}

/// A bound value. Explicit types for NULL allow native PostgreSQL binding.
#[derive(Clone, Copy)]
pub enum Parameter<'a> {
    Null(ParameterType),
    Boolean(bool),
    Integer(i64),
    Float(f64),
    Text(&'a str),
    Bytes(&'a [u8]),
    Uuid(Uuid),
    Date(NaiveDate),
    Timestamp(DateTime<Utc>),
    Json(&'a Value),
}

/// Values returned by a database provider, with binary data kept losslessly.
#[derive(Clone, Debug, PartialEq)]
pub enum Cell {
    Null,
    Boolean(bool),
    Integer(i64),
    Float(f64),
    Text(String),
    Bytes(Vec<u8>),
    Json(Value),
}

/// One row keyed by column name.
pub type Row = BTreeMap<String, Cell>;

/// Driver-provided metadata for a returned column.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Field {
    pub name: String,
    pub data_type_id: Option<u32>,
}

impl Field {
    /// PostgreSQL's built-in 64-bit integer type identifier.
    pub fn is_postgres_int8(&self) -> bool {
        const POSTGRES_INT8: u32 = 20;
        self.data_type_id == Some(POSTGRES_INT8)
    }

    /// PostgreSQL's built-in UUID type identifier, also exposed for nullable results.
    pub fn is_postgres_uuid(&self) -> bool {
        const POSTGRES_UUID: u32 = 2950;
        self.data_type_id == Some(POSTGRES_UUID)
    }
}

/// The normalized result of a database query.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct QueryResult {
    pub rows: Vec<Row>,
    pub row_count: Option<u64>,
    pub fields: Vec<Field>,
}

/// Classification safe for application telemetry and response mapping.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ErrorKind {
    Connection,
    InvalidParameters,
    UniqueViolation,
    ForeignKeyViolation,
    NotNullViolation,
    CheckViolation,
    Decode,
    Query,
}

/// A driver error with safe formatting and an explicitly accessible cause.
pub struct DatabaseError {
    kind: ErrorKind,
    code: Option<String>,
    cause: Option<Box<dyn Error + Send + Sync>>,
}

impl DatabaseError {
    /// Retain the classification, native driver code and underlying error.
    pub fn new(
        kind: ErrorKind,
        code: Option<String>,
        cause: Option<Box<dyn Error + Send + Sync>>,
    ) -> Self {
        Self { kind, code, cause }
    }

    /// The portable error classification.
    pub fn kind(&self) -> ErrorKind {
        self.kind
    }

    /// The driver's error code, for example SQLSTATE `23505`.
    pub fn code(&self) -> Option<&str> {
        self.code.as_deref()
    }
}

impl fmt::Debug for DatabaseError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DatabaseError")
            .field("kind", &self.kind)
            .field("code", &self.code)
            .finish_non_exhaustive()
    }
}

impl fmt::Display for DatabaseError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "database operation failed ({:?})", self.kind)
    }
}

impl Error for DatabaseError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        self.cause.as_deref().map(|error| error as &dyn Error)
    }
}

/// An object-safe database operation.
pub type DatabaseFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, DatabaseError>> + Send + 'a>>;

/// SQL syntax selected by the database binding for portable store operations.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum SqlDialect {
    #[default]
    Postgres,
    Sqlite,
    Mysql,
    DuckDb,
}

/// A thread-safe pool that can lease connections and start transactions.
pub trait Database: Send + Sync {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::default()
    }

    /// Whether a caller can open a transaction and issue individual statements on it.
    fn supports_interactive_transactions(&self) -> bool {
        true
    }

    fn query<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult>;
    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>>;
    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>>;
    /// Begin a schema change using the provider's transaction-scoped lock when available.
    fn begin_schema<'a>(&'a self, _resource: &'a str) -> DatabaseFuture<'a, Box<dyn Transaction>> {
        self.begin()
    }
    /// Execute a schema statement with the provider's schema lock when supported.
    fn schema_query<'a>(
        &'a self,
        _resource: &'a str,
        text: &'a str,
    ) -> DatabaseFuture<'a, QueryResult> {
        self.query(text, &[])
    }
    /// Optional pool utilization snapshot.
    fn stats(&self) -> Option<PoolStats> {
        None
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;
}

/// One exclusive connection. Dropping the handle returns it to its pool.
pub trait Connection: Send {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::default()
    }

    fn query<'a>(
        &'a mut self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult>;
}

/// An open transaction. Dropping the handle rolls back uncommitted changes.
/// A completed transaction is consumed, so it cannot accept further queries.
pub trait Transaction: Connection {
    fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn Transaction + '_>>;
    fn commit<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a;
    fn rollback<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a;
}

/// Actionable error when `with_transaction` is invoked on a database without interactive transactions.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InteractiveTransactionsUnsupported;

impl fmt::Display for InteractiveTransactionsUnsupported {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(
            "withTransaction(): the bonded database has no interactive transactions (Cloudflare D1). Group the writes into one batch instead.",
        )
    }
}

impl Error for InteractiveTransactionsUnsupported {}

/// Preserves both the application failure and rollback failure when rollback also errors.
#[derive(Debug)]
pub struct RollbackFailure {
    pub work_error: String,
    pub rollback_error: DatabaseError,
}

impl fmt::Display for RollbackFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "withTransaction(): the work failed and so did the rollback (work: {}; rollback: {})",
            self.work_error, self.rollback_error
        )
    }
}

impl Error for RollbackFailure {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        Some(&self.rollback_error)
    }
}

pub(crate) type AmbientTransactionSlot = Arc<Mutex<Option<Box<dyn Transaction>>>>;

tokio::task_local! {
    static ACTIVE_TRANSACTION: AmbientTransactionSlot;
}

pub(crate) fn active_transaction_slot() -> Option<AmbientTransactionSlot> {
    ACTIVE_TRANSACTION.try_with(Arc::clone).ok()
}

/// Return whether the current async task is executing inside an active ambient transaction.
pub fn has_active_transaction() -> bool {
    ACTIVE_TRANSACTION
        .try_with(|slot| slot.try_lock().is_ok_and(|guard| guard.is_some()))
        .unwrap_or(false)
}

/// Execute `text` against the current task's ambient transaction if one is active, or against `database`.
pub async fn query_in_context(
    database: &dyn Database,
    text: &str,
    parameters: &[Parameter<'_>],
) -> Result<QueryResult, DatabaseError> {
    if let Some(slot) = active_transaction_slot() {
        let mut guard = slot.lock().await;
        if let Some(transaction) = guard.as_mut() {
            return transaction.query(text, parameters).await;
        }
    }
    database.query(text, parameters).await
}

/// Run `operation` inside a task-local ambient transaction, joining any enclosing ambient transaction.
///
/// Nested calls reuse the outer transaction without starting a second one, while concurrent tasks
/// remain completely isolated. If both the callback and rollback fail, both errors are preserved in
/// the returned `DatabaseError` cause chain.
pub async fn with_ambient_transaction<T, E, Fut>(
    database: &dyn Database,
    operation: impl FnOnce() -> Fut,
) -> Result<T, E>
where
    Fut: Future<Output = Result<T, E>> + Send,
    E: From<DatabaseError> + fmt::Display,
{
    if has_active_transaction() {
        return operation().await;
    }
    if !database.supports_interactive_transactions() {
        return Err(DatabaseError::new(
            ErrorKind::Query,
            None,
            Some(Box::new(InteractiveTransactionsUnsupported)),
        )
        .into());
    }
    let transaction = database.begin().await?;
    let slot = Arc::new(Mutex::new(Some(transaction)));
    let result = ACTIVE_TRANSACTION
        .scope(Arc::clone(&slot), operation())
        .await;
    let transaction = slot.lock().await.take();
    match (result, transaction) {
        (Ok(value), Some(tx)) => {
            tx.commit().await?;
            Ok(value)
        }
        (Ok(value), None) => Ok(value),
        (Err(error), Some(tx)) => match tx.rollback().await {
            Ok(()) => Err(error),
            Err(rollback_error) => Err(DatabaseError::new(
                rollback_error.kind(),
                rollback_error.code().map(str::to_owned),
                Some(Box::new(RollbackFailure {
                    work_error: error.to_string(),
                    rollback_error,
                })),
            )
            .into()),
        },
        (Err(error), None) => Err(error),
    }
}

/// Commit an operation that succeeds and roll it back if its callback fails.
/// The SQL driver reports rollback failures through its own diagnostics and
/// an application error remains available to the caller.
pub async fn with_transaction<T, E>(
    database: &dyn Database,
    operation: impl for<'a> FnOnce(
        &'a mut dyn Transaction,
    ) -> Pin<Box<dyn Future<Output = Result<T, E>> + Send + 'a>>,
) -> Result<T, E>
where
    E: From<DatabaseError>,
{
    if !database.supports_interactive_transactions() {
        return Err(DatabaseError::new(
            ErrorKind::Query,
            None,
            Some(Box::new(InteractiveTransactionsUnsupported)),
        )
        .into());
    }
    let mut transaction = database.begin().await?;
    let result = operation(transaction.as_mut()).await;
    match result {
        Ok(result) => {
            transaction.commit().await?;
            Ok(result)
        }
        Err(error) => {
            // The provider retains the rollback error's classification in telemetry.
            let _rollback = transaction.rollback().await;
            Err(error)
        }
    }
}
