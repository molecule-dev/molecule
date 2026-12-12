//! SQLite with validated positional parameters and safe file defaults.

use std::path::Path;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use chrono::SecondsFormat;
use futures_util::TryStreamExt;
use molecule_api::config::ConfigProvider;
use molecule_api::database::{
    Cell, Connection, Database, DatabaseError, DatabaseFuture, ErrorKind, Field, Parameter,
    QueryResult, Row, SqlDialect, Transaction,
    sql_compatibility::{SqlCapabilities, SqlCapability, SqlFeature},
    sqlite_syntax::{Placeholder, placeholders},
};
use molecule_api::process_lifecycle::{LifecycleClient, Unregister};
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions, SqliteRow,
};
use sqlx::{
    Column, ConnectOptions, Either, Executor, Row as _, Statement as _, TypeInfo, ValueRef,
};
use std::{future::Future, pin::Pin};
use tokio::sync::Mutex;

use crate::adapter::{ActiveTransactions, register_database_lifecycle};
use crate::{FailureReporter, Operation};

mod transaction;

const DEFAULT_PATH: &str = "./data/app.db";

/// A pooled SQLite database. An in-memory database leases one connection.
#[derive(Clone)]
pub struct Sqlite {
    pool: SqlitePool,
    reporter: FailureReporter,
    active_transactions: ActiveTransactions,
}

/// The lazy SQLite connection shared by one application's migrations and database bond.
pub struct ConfiguredSqlitePool {
    config: Arc<dyn ConfigProvider>,
    settings: SqliteSettings,
    reporter: FailureReporter,
    connection: Mutex<Option<Arc<Sqlite>>>,
}

impl ConfiguredSqlitePool {
    pub fn new(
        config: Arc<dyn ConfigProvider>,
        settings: SqliteSettings,
        reporter: FailureReporter,
    ) -> Self {
        Self {
            config,
            settings,
            reporter,
            connection: Mutex::new(None),
        }
    }

    /// Whether this application has opened the configured database.
    pub async fn is_open(&self) -> bool {
        self.connection
            .lock()
            .await
            .as_ref()
            .is_some_and(|database| !database.pool.is_closed())
    }

    /// Resolve the configured file or memory database and share it across callers.
    pub async fn pool(&self) -> Result<Arc<Sqlite>, DatabaseError> {
        let mut connection = self.connection.lock().await;
        if let Some(pool) = connection
            .as_ref()
            .filter(|database| !database.pool.is_closed())
        {
            return Ok(pool.clone());
        }
        let path = self.config.get("SQLITE_PATH");
        let path = path.as_ref().map_or(DEFAULT_PATH, SecretValue::expose);
        let pool = Arc::new(Sqlite::open_path(path, self.settings, self.reporter.clone()).await?);
        *connection = Some(pool.clone());
        Ok(pool)
    }

    /// Close the current connection without forcing an unopened database to initialize.
    pub async fn close(&self) {
        let mut connection = self.connection.lock().await;
        if let Some(database) = connection.take() {
            database.pool.close().await;
        }
    }

    /// Register the database probe and ordered shutdown with the application's lifecycle.
    pub fn register_lifecycle(self: &Arc<Self>, lifecycle: &LifecycleClient<'_>) -> Unregister {
        let probe = self.clone();
        let close = self.clone();
        register_database_lifecycle(
            lifecycle,
            move || {
                let database = probe.clone();
                Box::pin(async move {
                    match database.pool().await {
                        Ok(pool) => pool.query("SELECT 1", &[]).await.is_ok().into(),
                        Err(_) => false.into(),
                    }
                })
            },
            Arc::new(move |_| {
                let database = close.clone();
                Box::pin(async move {
                    database.close().await;
                    Ok(())
                })
            }),
        )
    }
}

/// Defaults for a database opened from an application's filesystem path.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SqliteSettings {
    pub wal_mode: bool,
    pub foreign_keys: bool,
}

impl Default for SqliteSettings {
    fn default() -> Self {
        Self {
            wal_mode: true,
            foreign_keys: true,
        }
    }
}

impl Sqlite {
    /// Publish the configured SQLite path in the application's secrets report.
    pub fn register_secrets(definitions: &Definitions) {
        let mut path = Definition::required(
            "SQLITE_PATH",
            "SQLite database path — Filesystem path of the SQLite database file (created on first run).",
        );
        path.required = false;
        path.example = Some(DEFAULT_PATH.to_owned());
        path.default = Some(SecretValue::new(DEFAULT_PATH));
        definitions.register(path);
    }

    /// SQL constructs supported by the configured SQLite connection pool.
    pub fn sql_capabilities() -> SqlCapabilities {
        SqlCapabilities::from([
            (
                SqlFeature::FkReferentialAction,
                SqlCapability::native(
                    "This bond sets PRAGMA foreign_keys = ON on every connection so SQLite enforces referential actions.",
                ),
            ),
            (
                SqlFeature::PartialIndex,
                SqlCapability::native(
                    "The bond preserves SQLite partial index predicates when translating PostgreSQL type and function syntax.",
                ),
            ),
            (
                SqlFeature::UniquePartialIndex,
                SqlCapability::native(
                    "SQLite enforces unique partial indexes only for rows that match the predicate.",
                ),
            ),
        ])
    }

    /// Open a SQLite URL and apply foreign keys, a busy timeout and file WAL.
    pub async fn open(url: &str, reporter: FailureReporter) -> Result<Self, DatabaseError> {
        let database = url
            .trim_start_matches("sqlite://")
            .trim_start_matches("sqlite:");
        let (filename, query) = database.split_once('?').unwrap_or((database, ""));
        let mut private = filename.is_empty() || filename == ":memory:";
        let mut read_only = false;
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            if key == "mode" {
                private |= value == "memory";
                read_only |= value == "ro";
            }
        }
        let options = SqliteConnectOptions::from_str(url)
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Self::connect(
            options,
            private,
            read_only,
            SqliteSettings::default(),
            reporter,
        )
        .await
    }

    /// Open a literal SQLite file path, creating its parent directory when needed.
    /// Empty paths and `:memory:` select a private application database.
    pub async fn open_path(
        path: impl AsRef<Path>,
        settings: SqliteSettings,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let path = path.as_ref();
        let private = path.as_os_str().is_empty() || path.as_os_str() == ":memory:";
        let options = if private {
            SqliteConnectOptions::from_str("sqlite::memory:")
                .map_err(|error| reporter.driver(Operation::Open, error))?
        } else {
            if let Some(parent) = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
            {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(|error| reporter.driver(Operation::Open, error.into()))?;
            }
            SqliteConnectOptions::new().filename(path)
        };
        Self::connect(options, private, false, settings, reporter).await
    }

    async fn connect(
        options: SqliteConnectOptions,
        private: bool,
        read_only: bool,
        settings: SqliteSettings,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let options = options
            .create_if_missing(!read_only)
            .foreign_keys(settings.foreign_keys)
            .busy_timeout(Duration::from_secs(5))
            .disable_statement_logging();
        let options = if read_only {
            options
        } else {
            options.journal_mode(if private {
                SqliteJournalMode::Memory
            } else if settings.wal_mode {
                SqliteJournalMode::Wal
            } else {
                SqliteJournalMode::Delete
            })
        };
        let reset_reporter = reporter.clone();
        let pool = SqlitePoolOptions::new().max_connections(1).after_release(
            move |connection, _metadata| {
                let reporter = reset_reporter.clone();
                Box::pin(async move { reset_released_connection(connection, &reporter).await })
            },
        );
        let pool = if private {
            // Reaping the only connection drops the entire private database.
            pool.min_connections(1)
                .idle_timeout(None)
                .max_lifetime(None)
        } else {
            pool
        };
        let pool = pool
            .connect_with(options)
            .await
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Ok(Self {
            pool,
            reporter,
            active_transactions: ActiveTransactions::default(),
        })
    }
}

struct DirectSqlite<'a>(&'a Sqlite);

impl Database for DirectSqlite<'_> {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Sqlite
    }

    fn query<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        self.0.query_direct(text, parameters)
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        self.0.connect()
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        self.0.begin()
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        self.0.close()
    }
}

impl Sqlite {
    fn query_direct<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(async {
            check_sql_control(text, &self.reporter, false)?;
            let mut connection = self.acquire().await?;
            query_on(&mut connection, &self.reporter, text, parameters).await
        })
    }
}

impl Database for Sqlite {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Sqlite
    }

    fn query<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        if self.active_transactions.is_active() {
            return Box::pin(async move {
                let direct = DirectSqlite(self);
                molecule_api::database::query_in_context(&direct, text, parameters).await
            });
        }
        self.query_direct(text, parameters)
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        Box::pin(async {
            Ok(Box::new(Dedicated {
                connection: self.acquire().await?,
                reporter: self.reporter.clone(),
            }) as Box<dyn Connection>)
        })
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        Box::pin(async {
            let connection = self.acquire().await?;
            let guard = self.active_transactions.acquire();
            let root = transaction::Root::begin(connection, self.reporter.clone(), guard).await?;
            Ok(Box::new(root) as Box<dyn Transaction>)
        })
    }

    fn stats(&self) -> Option<molecule_api::database::PoolStats> {
        Some(molecule_api::database::PoolStats {
            total: self.pool.size() as usize,
            idle: self.pool.num_idle(),
            waiting: 0,
        })
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(self.pool.close())
    }
}

impl Sqlite {
    async fn acquire(&self) -> Result<sqlx::pool::PoolConnection<sqlx::Sqlite>, DatabaseError> {
        self.pool
            .acquire()
            .await
            .map_err(|error| self.reporter.driver(Operation::Connect, error))
    }
}

struct Dedicated {
    connection: sqlx::pool::PoolConnection<sqlx::Sqlite>,
    reporter: FailureReporter,
}

impl Connection for Dedicated {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Sqlite
    }

    fn query<'a>(
        &'a mut self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(query_on(
            &mut self.connection,
            &self.reporter,
            text,
            parameters,
        ))
    }
}

crate::migrations::implement_migrator!(
    Sqlite,
    "BEGIN IMMEDIATE",
    crate::migrations::SQLITE_LEDGER,
    Sqlite,
    "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    crate::migrations::apply_sqlite,
    crate::migrations::TableOwnership::from_plan,
    crate::migrations::reconcile_sqlite
);

fn check_sql_control(
    text: &str,
    reporter: &FailureReporter,
    in_transaction: bool,
) -> Result<(), DatabaseError> {
    use crate::migrations::{Dialect, mask, transaction_body};

    const OPEN: &[&[u8]] = &[b"BEGIN", b"SAVEPOINT"];
    const CHANGE: &[&[u8]] = &[
        b"BEGIN",
        b"SAVEPOINT",
        b"COMMIT",
        b"END",
        b"ROLLBACK",
        b"RELEASE",
    ];
    let blocked = if in_transaction { CHANGE } else { OPEN };
    // Ordinary statements do not need a second lexical scan or allocation.
    let includes_keyword = blocked.iter().any(|keyword| {
        text.as_bytes()
            .windows(keyword.len())
            .any(|word| word.eq_ignore_ascii_case(keyword))
    });
    let blocked_control = includes_keyword
        && if in_transaction {
            transaction_body(text, Dialect::Sqlite).is_none_or(|body| body.len() != text.len())
        } else {
            mask(text, Dialect::Sqlite).split(';').any(|statement| {
                let command = statement
                    .trim_start_matches(|character: char| {
                        character.is_whitespace() || character == '\u{feff}'
                    })
                    .split(|character: char| !character.is_ascii_alphanumeric() && character != '_')
                    .next()
                    .unwrap_or_default();
                blocked
                    .iter()
                    .any(|keyword| command.as_bytes().eq_ignore_ascii_case(keyword))
            })
        };
    if blocked_control {
        reporter.record(Operation::Query, ErrorKind::Query, None);
        return Err(DatabaseError::new(
            ErrorKind::Query,
            None,
            Some(Box::new(std::io::Error::other(if in_transaction {
                "change transaction state through the Molecule transaction handle"
            } else {
                "use a Molecule transaction or connection handle to open a SQLite transaction"
            }))),
        ));
    }
    Ok(())
}

async fn reset_released_connection(
    connection: &mut sqlx::SqliteConnection,
    reporter: &FailureReporter,
) -> Result<bool, sqlx::Error> {
    // SQLx tracks transactions opened through its Rust transaction API. SQLite
    // also allows a checked-out application connection to issue a raw BEGIN.
    connection.lock_handle().await?.remove_rollback_hook();
    match sqlx::query("ROLLBACK").execute(connection).await {
        Ok(_) => Ok(true),
        Err(sqlx::Error::Database(error))
            if error.message() == "cannot rollback - no transaction is active" =>
        {
            Ok(true)
        }
        Err(error) => {
            reporter.driver(Operation::Reset, error);
            Ok(false)
        }
    }
}

async fn query_on<'a>(
    connection: &'a mut sqlx::SqliteConnection,
    reporter: &'a FailureReporter,
    text: &'a str,
    parameters: &'a [Parameter<'a>],
) -> Result<QueryResult, DatabaseError> {
    if !valid_parameters(text, parameters.len()) {
        return Err(reporter.parameters());
    }
    let statement = (&mut *connection)
        .prepare(text)
        .await
        .map_err(|error| reporter.driver(Operation::Query, error))?;
    let fields = statement
        .columns()
        .iter()
        .map(|column| Field {
            name: column.name().to_owned(),
            data_type_id: None,
        })
        .collect::<Vec<_>>();
    let mut query = statement.query();
    for &parameter in parameters {
        query = match parameter {
            Parameter::Null(_) => query.bind(None::<String>),
            Parameter::Boolean(value) => query.bind(value),
            Parameter::Integer(value) => query.bind(value),
            Parameter::Float(value) => query.bind(value),
            Parameter::Text(value) => query.bind(value),
            Parameter::Bytes(value) => query.bind(value),
            Parameter::Uuid(value) => query.bind(value.to_string()),
            Parameter::Date(value) => query.bind(value.to_string()),
            Parameter::Timestamp(value) => {
                query.bind(value.to_rfc3339_opts(SecondsFormat::Millis, true))
            }
            Parameter::Json(value) => query.bind(sqlx::types::Json(value)),
        };
    }
    let mut rows = (&mut *connection).fetch_many(query);
    let mut output = QueryResult {
        fields,
        ..QueryResult::default()
    };
    while let Some(item) = rows
        .try_next()
        .await
        .map_err(|error| reporter.driver(Operation::Query, error))?
    {
        match item {
            Either::Left(result) => {
                let count = if output.fields.is_empty() {
                    result.rows_affected()
                } else {
                    output.rows.len() as u64
                };
                output.row_count = Some(count);
            }
            Either::Right(row) => {
                output.rows.push(
                    parse_row(&row).map_err(|error| reporter.driver(Operation::Query, error))?,
                );
            }
        }
    }
    Ok(output)
}

fn parse_row(row: &SqliteRow) -> Result<Row, sqlx::Error> {
    row.columns()
        .iter()
        .enumerate()
        .map(|(index, column)| {
            let raw = row.try_get_raw(index)?;
            let cell = if raw.is_null() {
                Cell::Null
            } else {
                match (column.type_info().name(), raw.type_info().name()) {
                    ("BOOLEAN", "INTEGER") => {
                        Cell::Boolean(row.try_get_unchecked::<i64, _>(index)? != 0)
                    }
                    ("BOOLEAN", "REAL") => {
                        Cell::Boolean(row.try_get_unchecked::<f64, _>(index)? != 0.0)
                    }
                    (_, "INTEGER") => Cell::Integer(row.try_get_unchecked(index)?),
                    (_, "REAL") => Cell::Float(row.try_get_unchecked(index)?),
                    (_, "BLOB") => Cell::Bytes(row.try_get_unchecked(index)?),
                    _ => Cell::Text(row.try_get_unchecked(index)?),
                }
            };
            Ok((column.name().to_owned(), cell))
        })
        .collect()
}

// SQLx's SQLite driver binds missing values as NULL and accepts `$0` internally.
// Validate the full arity first so these cases are deterministic across providers.
fn valid_parameters(text: &str, supplied: usize) -> bool {
    let mut numbered = 0;
    let mut anonymous = 0;
    for placeholder in placeholders(text) {
        match placeholder {
            Placeholder::Anonymous(_) => anonymous += 1,
            Placeholder::Numbered { index, .. } => {
                let Some(index) = index.filter(|index| *index > 0 && *index <= supplied) else {
                    return false;
                };
                numbered = numbered.max(index);
            }
        }
    }
    (numbered == 0 || anonymous == 0) && numbered.max(anonymous) == supplied
}
