//! One native DuckDB connection with typed bindings and transactional leases.
//!
//! Install a DuckDB 1.4.4 shared library and point `DUCKDB_LIB_DIR` at its
//! directory when linking. Include that directory in the platform's library
//! search path when starting the application. Hosted Linux checks use the
//! published `@duckdb/node-bindings-linux-x64@1.4.4-r.1` library.

pub mod dialect;
pub mod migrator;
pub mod store;
mod values;

use std::{
    collections::BTreeMap,
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc, Mutex as BlockingMutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use duckdb::{AccessMode, Config as EngineConfig, Connection as Engine, params_from_iter};
use molecule_api::{
    bond::Registry,
    database::{
        Cell, Connection, Database, DatabaseError, DatabaseFuture, ErrorKind, Field, Parameter,
        PoolStats, QueryResult, Row, Transaction,
    },
    process_lifecycle::{Check, Hook, LifecycleClient, PROCESS_LIFECYCLE, Unregister},
    secrets::{Definition, Definitions, SecretValue},
};
use sqlparser::{
    dialect::DuckDbDialect,
    tokenizer::{Token, Tokenizer},
};
use tokio::sync::{Mutex, OwnedMutexGuard};

pub use dialect::{
    ParsedCreateIndex, SqlStatement, TranslateError, UnsupportedSqlFeature, mask_sql,
    parse_create_index_statement, referential_actions_in, split_sql_columns, split_sql_statements,
    sql_capabilities, translate_ddl_to_duckdb,
};
pub use migrator::{DuckDbMigrator, is_idempotency_error};
pub use store::{DuckDbStore, create_store};
pub use values::parse_json_columns;

const ACQUIRE_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_MEMORY_LIMIT: &str = "1GB";
const DEFAULT_THREADS: u64 = 4;

/// Secret definitions required/optional for `@molecule/api-database-duckdb`.
pub fn secret_definitions() -> Vec<Definition> {
    let mut path = Definition::required(
        "DUCKDB_PATH",
        "DuckDB database path — Filesystem path of the DuckDB database file (created on first run), or :memory:.",
    );
    path.required = false;
    path.example = Some("./data/app.duckdb".to_owned());
    path.default = Some(SecretValue::new("./data/app.duckdb"));
    vec![path]
}

/// Publish the DuckDB secret definitions in the application's secrets registry.
pub fn register_duckdb_definitions(definitions: &Definitions) {
    definitions.register_many(secret_definitions());
}

#[derive(Clone, Default)]
pub enum Location {
    #[default]
    Memory,
    File(PathBuf),
}

#[derive(Clone, Default)]
pub struct Config {
    pub location: Location,
}

/// Full configuration options matching `@molecule/api-database-duckdb`'s `DuckdbConfig`.
#[derive(Clone)]
pub struct OpenOptions {
    pub location: Location,
    pub memory_limit: String,
    pub threads: u64,
    pub read_only: bool,
    pub acquire_timeout: Duration,
    pub extra_config: BTreeMap<String, String>,
}

impl Default for OpenOptions {
    fn default() -> Self {
        Self {
            location: Location::Memory,
            memory_limit: DEFAULT_MEMORY_LIMIT.to_owned(),
            threads: DEFAULT_THREADS,
            read_only: false,
            acquire_timeout: ACQUIRE_TIMEOUT,
            extra_config: BTreeMap::new(),
        }
    }
}

impl OpenOptions {
    /// Resolve `DUCKDB_PATH`, `DUCKDB_MEMORY_LIMIT`, and `DUCKDB_THREADS` from environment variables.
    pub fn from_env() -> Result<Self, DatabaseError> {
        let mut options = Self::default();
        if let Ok(path) = std::env::var("DUCKDB_PATH") {
            let trimmed = path.trim();
            if trimmed == ":memory:" {
                options.location = Location::Memory;
            } else if !trimmed.is_empty() {
                options.location = Location::File(PathBuf::from(trimmed));
            }
        }
        if let Ok(limit) = std::env::var("DUCKDB_MEMORY_LIMIT") {
            let trimmed = limit.trim();
            if !trimmed.is_empty() {
                options.memory_limit = trimmed.to_owned();
            }
        }
        if let Ok(threads) = std::env::var("DUCKDB_THREADS") {
            let trimmed = threads.trim();
            if !trimmed.is_empty() {
                let parsed = trimmed
                    .parse::<u64>()
                    .ok()
                    .filter(|&n| n > 0)
                    .ok_or_else(|| failure(ErrorKind::InvalidParameters))?;
                options.threads = parsed;
            }
        }
        Ok(options)
    }
}

pub struct DuckDb {
    engine: Arc<BlockingMutex<Option<Engine>>>,
    exclusive: Arc<Mutex<()>>,
    locked: Arc<AtomicBool>,
    waiting: Arc<AtomicUsize>,
    acquire_timeout: Duration,
}

impl DuckDb {
    pub async fn open(config: Config) -> Result<Self, DatabaseError> {
        Self::open_with_options(OpenOptions {
            location: config.location,
            ..OpenOptions::default()
        })
        .await
    }

    /// Open DuckDB with explicit resource limits, read-only mode, extra settings, and timeout.
    pub async fn open_with_options(options: OpenOptions) -> Result<Self, DatabaseError> {
        let acquire_timeout = options.acquire_timeout;
        let database = Self::with_native_connection(move || {
            let mut engine_opts = EngineConfig::default()
                .enable_external_access(false)
                .and_then(|opts| opts.enable_autoload_extension(false))
                .and_then(|opts| opts.max_memory(&options.memory_limit))
                .and_then(|opts| opts.threads(options.threads as i64))
                .map_err(|_| failure(ErrorKind::InvalidParameters))?;
            if options.read_only {
                engine_opts = engine_opts
                    .access_mode(AccessMode::ReadOnly)
                    .map_err(|_| failure(ErrorKind::InvalidParameters))?;
            }
            for (key, value) in &options.extra_config {
                engine_opts = engine_opts
                    .with(key, value)
                    .map_err(|_| failure(ErrorKind::InvalidParameters))?;
            }
            match options.location {
                Location::Memory => Engine::open_in_memory_with_flags(engine_opts),
                Location::File(path)
                    if path.is_absolute()
                        && path.to_str().is_some_and(|path| !path.contains('\0')) =>
                {
                    Engine::open_with_flags(path, engine_opts)
                }
                Location::File(_) => return Err(failure(ErrorKind::InvalidParameters)),
            }
            .map_err(|_| failure(ErrorKind::Connection))
        })
        .await?;
        Ok(Self {
            acquire_timeout,
            ..database
        })
    }

    /// Adopt a native connection opened by a DuckDB extension provider.
    /// The initializer runs off the asynchronous executor and owns its config.
    pub async fn with_native_connection(
        open: impl FnOnce() -> Result<Engine, DatabaseError> + Send + 'static,
    ) -> Result<Self, DatabaseError> {
        let engine = tokio::task::spawn_blocking(open)
            .await
            .map_err(|_| failure(ErrorKind::Connection))??;
        Ok(Self {
            engine: Arc::new(BlockingMutex::new(Some(engine))),
            exclusive: Arc::new(Mutex::new(())),
            locked: Arc::new(AtomicBool::new(false)),
            waiting: Arc::new(AtomicUsize::new(0)),
            acquire_timeout: ACQUIRE_TIMEOUT,
        })
    }

    /// Register readiness (`SELECT 1`, critical, 2s) and shutdown (`close()`, order 40, 10s) hooks.
    pub fn register_lifecycle(self: &Arc<Self>, registry: &Registry) -> Option<[Unregister; 2]> {
        registry.get(PROCESS_LIFECYCLE)?;
        Some(self.register_lifecycle_deferred(registry))
    }

    /// Queue readiness and shutdown hooks before the lifecycle provider is bonded.
    pub fn register_lifecycle_deferred(self: &Arc<Self>, registry: &Registry) -> [Unregister; 2] {
        let lifecycle = LifecycleClient::new(registry);
        let check_db = Arc::downgrade(self);
        let shutdown_db = check_db.clone();
        let check = lifecycle.register_readiness_check(Check {
            name: "database".into(),
            critical: true,
            timeout: Some(Duration::from_secs(2)),
            run: Arc::new(move || {
                let db = check_db.upgrade();
                Box::pin(async move {
                    match db {
                        Some(db) => db.query("SELECT 1", &[]).await.is_ok(),
                        None => false,
                    }
                    .into()
                })
            }),
        });
        let shutdown = lifecycle.register_shutdown_hook(Hook {
            name: "database-pool".into(),
            order: 40,
            timeout: Some(Duration::from_secs(10)),
            run: Arc::new(move |_| {
                let db = shutdown_db.upgrade();
                Box::pin(async move {
                    if let Some(db) = db {
                        db.close().await;
                    }
                    Ok(())
                })
            }),
        });
        [check, shutdown]
    }

    async fn lease(&self) -> Result<Arc<Lease>, DatabaseError> {
        struct WaitGuard(Arc<AtomicUsize>);
        impl Drop for WaitGuard {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::AcqRel);
            }
        }
        self.waiting.fetch_add(1, Ordering::AcqRel);
        let _wait = WaitGuard(self.waiting.clone());
        let exclusive =
            tokio::time::timeout(self.acquire_timeout, self.exclusive.clone().lock_owned())
                .await
                .map_err(|_| failure(ErrorKind::Connection))?;
        self.locked.store(true, Ordering::Release);
        Ok(Arc::new(Lease {
            engine: self.engine.clone(),
            locked: self.locked.clone(),
            _exclusive: exclusive,
        }))
    }
}

struct Lease {
    engine: Arc<BlockingMutex<Option<Engine>>>,
    locked: Arc<AtomicBool>,
    _exclusive: OwnedMutexGuard<()>,
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.locked.store(false, Ordering::Release);
    }
}

impl Lease {
    async fn run<T, F>(self: Arc<Self>, action: F) -> Result<T, DatabaseError>
    where
        T: Send + 'static,
        F: FnOnce(&Engine) -> Result<T, DatabaseError> + Send + 'static,
    {
        tokio::task::spawn_blocking(move || {
            let connection = self
                .engine
                .lock()
                .map_err(|_| failure(ErrorKind::Connection))?;
            action(
                connection
                    .as_ref()
                    .ok_or_else(|| failure(ErrorKind::Connection))?,
            )
        })
        .await
        .map_err(|_| failure(ErrorKind::Connection))?
    }

    async fn query(
        self: Arc<Self>,
        sql: &str,
        parameters: &[Parameter<'_>],
    ) -> Result<QueryResult, DatabaseError> {
        let sql = sql.to_owned();
        let values = parameters
            .iter()
            .copied()
            .map(values::parameter)
            .collect::<Vec<_>>();
        self.run(move |database| query(database, &sql, values))
            .await
    }

    async fn control(self: Arc<Self>, statement: &'static str) -> Result<(), DatabaseError> {
        self.run(move |database| database.execute_batch(statement).map_err(translate))
            .await
    }
}

struct Handle {
    lease: Arc<Lease>,
}

impl Connection for Handle {
    fn query<'a>(
        &'a mut self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(self.lease.clone().query(text, parameters))
    }
}

struct TransactionLease {
    lease: Arc<Lease>,
    finished: bool,
}

impl Connection for TransactionLease {
    fn query<'a>(
        &'a mut self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(self.lease.clone().query(text, parameters))
    }
}

impl Transaction for TransactionLease {
    fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn Transaction + '_>> {
        Box::pin(async { Err(failure(ErrorKind::Query)) })
    }

    fn commit<'a>(mut self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        Box::pin(async move {
            self.lease.clone().control("COMMIT").await?;
            self.finished = true;
            Ok(())
        })
    }

    fn rollback<'a>(mut self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        Box::pin(async move {
            self.lease.clone().control("ROLLBACK").await?;
            self.finished = true;
            Ok(())
        })
    }
}

impl Drop for TransactionLease {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let lease = self.lease.clone();
        let rollback = move || {
            if let Ok(connection) = lease.engine.lock() {
                if let Some(connection) = connection.as_ref() {
                    let _ = connection.execute_batch("ROLLBACK");
                }
            }
        };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn_blocking(rollback);
        } else {
            rollback();
        }
    }
}

impl Database for DuckDb {
    fn query<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(async move { self.lease().await?.query(text, parameters).await })
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        Box::pin(async {
            let lease = self.lease().await?;
            lease.clone().run(|_| Ok(())).await?;
            Ok(Box::new(Handle { lease }) as Box<dyn Connection>)
        })
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        Box::pin(async {
            let lease = self.lease().await?;
            lease
                .clone()
                .run(move |engine| {
                    engine
                        .execute_batch("BEGIN TRANSACTION")
                        .map_err(translate)?;
                    Ok(Box::new(TransactionLease {
                        lease,
                        finished: false,
                    }) as Box<dyn Transaction>)
                })
                .await
        })
    }

    fn stats(&self) -> Option<PoolStats> {
        let locked = self.locked.load(Ordering::Acquire);
        Some(PoolStats {
            total: 1,
            idle: usize::from(!locked),
            waiting: self.waiting.load(Ordering::Acquire),
        })
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async {
            let exclusive = self.exclusive.clone().lock_owned().await;
            let engine = self.engine.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _exclusive = exclusive;
                if let Ok(mut connection) = engine.lock() {
                    let _ = connection.take();
                }
            })
            .await;
        })
    }
}

fn query(
    database: &Engine,
    sql: &str,
    parameters: Vec<duckdb::types::Value>,
) -> Result<QueryResult, DatabaseError> {
    let command = statement_kind(sql, !parameters.is_empty())?;
    let mut statement = database.prepare(sql).map_err(translate)?;
    let mut answers = statement
        .query(params_from_iter(parameters))
        .map_err(translate)?;
    let names = answers
        .as_ref()
        .ok_or_else(|| failure(ErrorKind::Decode))?
        .column_names();
    let mut data = Vec::new();
    while let Some(answer) = answers.next().map_err(translate)? {
        let row = names
            .iter()
            .enumerate()
            .map(|(index, name)| {
                let datum = answer
                    .get::<_, duckdb::types::Value>(index)
                    .map_err(translate)?;
                Ok((name.clone(), values::cell(datum)?))
            })
            .collect::<Result<Row, DatabaseError>>()?;
        data.push(row);
    }
    if names.as_slice() == ["Count"]
        && data.len() == 1
        && matches!(command.as_str(), "INSERT" | "UPDATE" | "DELETE" | "MERGE")
    {
        if let Some(Cell::Integer(count)) = data[0].get("Count") {
            return Ok(QueryResult {
                row_count: u64::try_from(*count).ok(),
                ..QueryResult::default()
            });
        }
    }
    Ok(QueryResult {
        row_count: Some(data.len() as u64),
        fields: names
            .into_iter()
            .map(|name| Field {
                name,
                data_type_id: None,
            })
            .collect(),
        rows: data,
    })
}

fn statement_kind(sql: &str, bound: bool) -> Result<String, DatabaseError> {
    let tokens = Tokenizer::new(&DuckDbDialect, sql)
        .tokenize()
        .map_err(|_| failure(ErrorKind::Query))?;
    let mut command = String::new();
    let mut count = 0;
    for statement in tokens.split(|token| *token == Token::SemiColon) {
        let Some(first) = statement
            .iter()
            .find(|token| !matches!(token, Token::Whitespace(_)))
        else {
            continue;
        };
        count += 1;
        command = match first {
            Token::Word(word) if word.quote_style.is_none() => word.value.to_ascii_uppercase(),
            _ => String::new(),
        };
        if matches!(
            command.as_str(),
            "BEGIN" | "START" | "COMMIT" | "END" | "ROLLBACK" | "ABORT" | "SAVEPOINT" | "RELEASE"
        ) || (bound && count > 1)
        {
            return Err(failure(ErrorKind::InvalidParameters));
        }
    }
    if count == 0 {
        return Err(failure(ErrorKind::InvalidParameters));
    }
    Ok(command)
}

fn translate(error: duckdb::Error) -> DatabaseError {
    let raw = error.to_string();
    let lower = raw.to_ascii_lowercase();
    let (kind, code) = if lower.contains("duplicate key") || lower.contains("unique constraint") {
        (ErrorKind::UniqueViolation, Some("23505"))
    } else if lower.contains("foreign key constraint") {
        (ErrorKind::ForeignKeyViolation, Some("23503"))
    } else if lower.contains("not null constraint") {
        (ErrorKind::NotNullViolation, Some("23502"))
    } else if lower.contains("check constraint") {
        (ErrorKind::CheckViolation, Some("23514"))
    } else {
        (ErrorKind::Query, None)
    };
    DatabaseError::new(kind, code.map(str::to_owned), Some(Box::new(error)))
}

fn failure(kind: ErrorKind) -> DatabaseError {
    DatabaseError::new(kind, None, None)
}
