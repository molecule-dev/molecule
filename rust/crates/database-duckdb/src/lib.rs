//! One native DuckDB connection with typed bindings and transactional leases.
//!
//! Install a DuckDB 1.4.4 shared library and point `DUCKDB_LIB_DIR` at its
//! directory when linking. Include that directory in the platform's library
//! search path when starting the application. Hosted Linux checks use the
//! published `@duckdb/node-bindings-linux-x64@1.4.4-r.1` library.

mod values;

use std::{
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Mutex as BlockingMutex},
    time::Duration,
};

use duckdb::{Config as EngineConfig, Connection as Engine, params_from_iter};
use molecule_api::database::{
    Cell, Connection, Database, DatabaseError, DatabaseFuture, ErrorKind, Field, Parameter,
    QueryResult, Row, Transaction,
};
use sqlparser::{
    dialect::DuckDbDialect,
    tokenizer::{Token, Tokenizer},
};
use tokio::sync::{Mutex, OwnedMutexGuard};

const ACQUIRE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Default)]
pub enum Location {
    #[default]
    Memory,
    File(PathBuf),
}

#[derive(Default)]
pub struct Config {
    pub location: Location,
}

pub struct DuckDb {
    engine: Arc<BlockingMutex<Option<Engine>>>,
    exclusive: Arc<Mutex<()>>,
}

impl DuckDb {
    pub async fn open(config: Config) -> Result<Self, DatabaseError> {
        Self::with_native_connection(move || {
            let options = EngineConfig::default()
                .enable_external_access(false)
                .and_then(|options| options.enable_autoload_extension(false))
                .and_then(|options| options.max_memory("1GB"))
                .and_then(|options| options.threads(4))
                .map_err(|_| failure(ErrorKind::InvalidParameters))?;
            match config.location {
                Location::Memory => Engine::open_in_memory_with_flags(options),
                Location::File(path)
                    if path.is_absolute()
                        && path.to_str().is_some_and(|path| !path.contains('\0')) =>
                {
                    Engine::open_with_flags(path, options)
                }
                Location::File(_) => return Err(failure(ErrorKind::InvalidParameters)),
            }
            .map_err(|_| failure(ErrorKind::Connection))
        })
        .await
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
        })
    }

    async fn lease(&self) -> Result<Arc<Lease>, DatabaseError> {
        let exclusive = tokio::time::timeout(ACQUIRE_TIMEOUT, self.exclusive.clone().lock_owned())
            .await
            .map_err(|_| failure(ErrorKind::Connection))?;
        Ok(Arc::new(Lease {
            engine: self.engine.clone(),
            _exclusive: exclusive,
        }))
    }
}

struct Lease {
    engine: Arc<BlockingMutex<Option<Engine>>>,
    _exclusive: OwnedMutexGuard<()>,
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
    let error = error.to_string().to_ascii_lowercase();
    let (kind, code) = if error.contains("duplicate key") || error.contains("unique constraint") {
        (ErrorKind::UniqueViolation, Some("23505"))
    } else if error.contains("foreign key constraint") {
        (ErrorKind::ForeignKeyViolation, Some("23503"))
    } else if error.contains("not null constraint") {
        (ErrorKind::NotNullViolation, Some("23502"))
    } else if error.contains("check constraint") {
        (ErrorKind::CheckViolation, Some("23514"))
    } else {
        (ErrorKind::Query, None)
    };
    DatabaseError::new(kind, code.map(str::to_owned), None)
}

fn failure(kind: ErrorKind) -> DatabaseError {
    DatabaseError::new(kind, None, None)
}
