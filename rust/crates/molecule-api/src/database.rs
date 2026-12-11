//! Driver-independent queries and transaction ownership for API providers.

use std::collections::BTreeMap;
use std::error::Error;
use std::fmt;
use std::future::Future;
use std::pin::Pin;

use chrono::{DateTime, NaiveDate, Utc};
use serde_json::Value;
use uuid::Uuid;

use crate::bond::Category;

pub mod migration;
pub mod sql_compatibility;
pub mod sqlite_syntax;

/// The core database category.
pub const DATABASE: Category<dyn Database> = Category::new("database");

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
#[derive(Debug, Default)]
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
