//! A single SQLx connection to an isolated PGlite WebAssembly engine, with shared in-process
//! instance coordination, multi-statement `exec()`, and live-pool `dump_data_dir()` support.

#![cfg(unix)]

pub mod archive;
mod control;
pub mod registry;
pub mod sql;

use std::{
    collections::BTreeMap,
    fs::File,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    process::Stdio,
    sync::{Arc, OnceLock},
    time::Duration,
};

use molecule_api::{
    analytics::{BondFailure, BondFailures},
    database::{
        Connection, Database, DatabaseError, DatabaseFuture, ErrorKind, Parameter, PoolStats,
        QueryResult, SqlDialect, Transaction, has_active_transaction,
        migration::{MigrationFuture, MigrationPlan, Migrator},
        sql_compatibility::{SqlCapabilities, SqlCapability, SqlFeature},
    },
    secrets::{Definition, Definitions, SecretValue},
};
use molecule_api_sqlx::{FailureReporter, Operation, Postgres};
use tokio::{
    io::{AsyncReadExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{Mutex, OwnedRwLockReadGuard, RwLock},
    time,
};

use crate::{
    control::ControlChannel,
    registry::{acquire_directory_lease, canonicalize_data_dir},
};
pub use crate::{
    registry::{InstanceLease, InstanceRegistry},
    sql::{exec_sql, split_sql_statements},
};

pub const MEMORY_DATA_DIR: &str = "memory://";
pub const DEFAULT_NODE_DATA_DIR: &str = "./data/pglite";
const PORT: u16 = 5432;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const CLOSED_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug)]
pub struct Config {
    /// Absolute path to the trusted Node.js executable.
    pub node: PathBuf,
    /// Directory containing PGlite 0.5.11 and its matching PostgreSQL wire server.
    pub engine_directory: PathBuf,
    /// Directory opened by PGlite. Omit it for a fresh in-memory database.
    pub data_directory: Option<PathBuf>,
    pub acquire_timeout: Duration,
}

/// Snapshot captured from a live, quiesced PGlite instance (matching TypeScript `DataDirDump`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DataDirDump {
    /// Gzipped tar archive produced by `PGlite.dumpDataDir('gzip')` after `CHECKPOINT`.
    pub bytes: Vec<u8>,
    /// User table row counts and sequence positions read under the same quiesce lock.
    pub tables: BTreeMap<String, String>,
    /// `server_version` reported by the engine.
    pub postgres_version: String,
}

/// Process-scoped registry tracking open PGlite instances keyed by canonical `data_dir`.
#[derive(Clone, Default)]
pub struct PgliteRegistry {
    inner: Arc<InstanceRegistry<PgliteCore>>,
}

impl PgliteRegistry {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(InstanceRegistry::new()),
        }
    }

    pub fn active_refs(&self, canonical_dir: &str) -> usize {
        self.inner.active_refs(canonical_dir)
    }

    pub fn is_open(&self, canonical_dir: &str) -> bool {
        self.inner.is_open(canonical_dir)
    }

    pub fn open_count(&self) -> usize {
        self.inner.open_count()
    }

    pub(crate) fn join_if_open(&self, canonical_dir: &str) -> Option<InstanceLease<PgliteCore>> {
        self.inner.join_if_open(canonical_dir)
    }
}

/// Returns the process-wide shared PGlite instance registry.
pub fn global_registry() -> &'static PgliteRegistry {
    static GLOBAL: OnceLock<PgliteRegistry> = OnceLock::new();
    GLOBAL.get_or_init(PgliteRegistry::new)
}

/// Bridge a `BondFailures` analytics collector to `molecule_api_sqlx::FailureReporter`
/// under bond `"database-pglite"` (matching TypeScript `failures.ts`).
pub fn bond_failure_reporter(failures: Arc<BondFailures>) -> FailureReporter {
    FailureReporter::new(move |failure| {
        let operation = match failure.operation {
            Operation::Open => "open",
            Operation::Connect => "connect",
            Operation::Query => "query",
            Operation::Begin => "begin",
            Operation::Commit => "commit",
            Operation::Rollback => "rollback",
            Operation::Reset => "reset",
            Operation::Migrate => "migrate",
        };
        let error_name = error_kind_label(failure.kind);
        failures.track(BondFailure {
            bond: "database-pglite",
            operation,
            error_name,
            message: None,
            detail: None,
        });
    })
}

fn error_kind_label(kind: ErrorKind) -> &'static str {
    match kind {
        ErrorKind::Connection => "Connection",
        ErrorKind::InvalidParameters => "InvalidParameters",
        ErrorKind::UniqueViolation => "UniqueViolation",
        ErrorKind::ForeignKeyViolation => "ForeignKeyViolation",
        ErrorKind::NotNullViolation => "NotNullViolation",
        ErrorKind::CheckViolation => "CheckViolation",
        ErrorKind::Decode => "Decode",
        ErrorKind::Query => "Query",
    }
}

pub struct Pglite {
    lease: InstanceLease<PgliteCore>,
}

pub(crate) struct PgliteCore {
    pool: Postgres,
    data_dir: String,
    acquire_timeout: Duration,
    quiesce: Arc<RwLock<()>>,
    engine: Mutex<Option<Engine>>,
    reporter: FailureReporter,
    _socket: tempfile::TempDir,
}

struct Engine {
    child: Option<Child>,
    control: Option<ControlChannel<ChildStdin, BufReader<ChildStdout>>>,
    lease: Option<File>,
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.control.take();
        let Some(mut child) = self.child.take() else {
            return;
        };
        let _ = child.start_kill();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let lease = self.lease.take();
            runtime.spawn(async move {
                let _lease = lease;
                let _ = child.wait().await;
            });
        }
    }
}

/// Resolve the PGlite data directory matching TypeScript `chooseDataDir`.
pub fn choose_data_dir(configured: Option<&str>, env_value: Option<&str>) -> String {
    configured
        .or(env_value)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_NODE_DATA_DIR)
        .to_owned()
}

impl Pglite {
    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(Definition {
            required: false,
            example: Some(DEFAULT_NODE_DATA_DIR.to_owned()),
            default: Some(SecretValue::new(DEFAULT_NODE_DATA_DIR)),
            ..Definition::required(
                "PGLITE_DATA_DIR",
                "PGlite data directory — a filesystem path (Node), idb://<name> (browser IndexedDB), or memory:// (in memory).",
            )
        });
    }

    pub fn sql_capabilities() -> SqlCapabilities {
        SqlCapabilities::from([
            (
                SqlFeature::FkReferentialAction,
                SqlCapability::native(
                    "PGlite is PostgreSQL compiled to WebAssembly; the bond applies the statement as written and the engine enforces the action.",
                ),
            ),
            (
                SqlFeature::PartialIndex,
                SqlCapability::native(
                    "PGlite is PostgreSQL and supports partial indexes; the statement is applied as written.",
                ),
            ),
            (
                SqlFeature::UniquePartialIndex,
                SqlCapability::native(
                    "PGlite is PostgreSQL and supports UNIQUE partial indexes; the statement is applied as written, so only rows matching the predicate are constrained.",
                ),
            ),
        ])
    }

    pub fn data_dir(&self) -> &str {
        &self.lease.get().data_dir
    }

    /// Current in-process reference count for the underlying PGlite instance.
    pub fn active_refs(&self) -> usize {
        self.lease.current_refs()
    }

    /// Reference count observed when this handle was acquired (`> 1` means it joined an existing instance).
    pub fn refs_at_acquire(&self) -> usize {
        self.lease.refs_at_acquire()
    }

    /// Open a dedicated exclusive PGlite handle, registering it in the process-wide registry so
    /// live-pool archive capture can quiesce and snapshot it. Fails with `ErrorKind::Connection`
    /// if the same canonical persistent directory is already open.
    pub async fn open(config: Config, reporter: FailureReporter) -> Result<Self, DatabaseError> {
        Self::open_exclusive_in_registry(global_registry(), config, reporter).await
    }

    /// Open or join a shared ref-counted PGlite instance per canonical `data_directory` in the
    /// process-wide registry (matching TypeScript `createPool` / `acquireInstance`).
    ///
    /// In-memory databases (`data_directory: None`) always open an independent unshared instance.
    pub async fn open_shared(
        config: Config,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        Self::open_in_registry(global_registry(), config, reporter).await
    }

    /// Open or join a shared ref-counted PGlite instance inside an explicit [`PgliteRegistry`].
    pub async fn open_in_registry(
        registry: &PgliteRegistry,
        config: Config,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        Self::open_with_mode(registry, config, reporter, false).await
    }

    /// Open an exclusive PGlite instance inside an explicit [`PgliteRegistry`].
    pub async fn open_exclusive_in_registry(
        registry: &PgliteRegistry,
        config: Config,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        Self::open_with_mode(registry, config, reporter, true).await
    }

    async fn open_with_mode(
        registry: &PgliteRegistry,
        config: Config,
        reporter: FailureReporter,
        exclusive: bool,
    ) -> Result<Self, DatabaseError> {
        if !config.node.is_absolute()
            || !config.engine_directory.is_absolute()
            || config
                .data_directory
                .as_ref()
                .is_some_and(|path| !path.is_absolute())
            || config.acquire_timeout.is_zero()
        {
            return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
        }

        let canonical_target = match &config.data_directory {
            Some(directory) => Some(
                canonicalize_data_dir(directory)
                    .await
                    .map_err(|err| report_open_failure(&reporter, err))?,
            ),
            None => None,
        };
        let key = match &canonical_target {
            Some(target) => Some(path_string(target)?.to_owned()),
            None => None,
        };

        let open_core = || async {
            let (directory, lease) = match &canonical_target {
                Some(target) => {
                    let file_lease = acquire_directory_lease(target)
                        .map_err(|err| report_open_failure(&reporter, err))?;
                    (path_string(target)?.to_owned(), Some(file_lease))
                }
                None => (MEMORY_DATA_DIR.to_owned(), None),
            };
            spawn_pglite_core(config, directory, lease, reporter.clone()).await
        };

        let lease = if exclusive {
            if let Some(ref k) = key
                && registry.is_open(k)
            {
                return Err(report_open_failure(&reporter, unavailable()));
            }
            registry.inner.acquire_exclusive(key, open_core).await?
        } else {
            registry.inner.acquire(key, open_core).await?
        };

        Ok(Self { lease })
    }

    /// Execute one or more parameterless SQL statements through PGlite's simple-query protocol
    /// (matching TypeScript `PglitePool.exec(sql)`).
    ///
    /// When an ambient transaction (`with_ambient_transaction`) is active, statements join it.
    pub async fn exec(&self, sql: &str) -> Result<(), DatabaseError> {
        if self.lease.is_released() {
            return Err(unavailable());
        }
        if has_active_transaction() {
            exec_sql(self, sql).await?;
            return Ok(());
        }
        let core = self.lease.get();
        let _quiesce = time::timeout(core.acquire_timeout, core.quiesce.clone().write_owned())
            .await
            .map_err(|_| report_query_failure(&core.reporter, unavailable()))?;
        let mut engine_guard = core.engine.lock().await;
        let Some(engine) = engine_guard.as_mut() else {
            return Err(report_query_failure(&core.reporter, unavailable()));
        };
        let Some(control) = engine.control.as_mut() else {
            return Err(report_query_failure(&core.reporter, unavailable()));
        };
        control
            .exec(sql, core.acquire_timeout)
            .await
            .map_err(|err| report_query_failure(&core.reporter, err))?;
        Ok(())
    }

    /// Quiesce this live PGlite instance (waiting for active queries/transactions to drain),
    /// record table/sequence counts, run `CHECKPOINT`, and capture a gzipped tar archive via
    /// `PGlite.dumpDataDir('gzip')` without closing the pool.
    pub async fn dump_data_dir(&self, max_bytes: usize) -> Result<DataDirDump, DatabaseError> {
        if self.lease.is_released() {
            return Err(unavailable());
        }
        self.lease.get().dump_data_dir(max_bytes).await
    }

    async fn read_quiesce(&self) -> Result<OwnedRwLockReadGuard<()>, DatabaseError> {
        if self.lease.is_released() {
            return Err(unavailable());
        }
        let core = self.lease.get();
        time::timeout(core.acquire_timeout, core.quiesce.clone().read_owned())
            .await
            .map_err(|_| unavailable())
    }

    pub(crate) async fn stop_retaining_lease(&self) -> Result<Option<File>, DatabaseError> {
        match self
            .lease
            .release(|core| async move { core.stop_retaining_lease().await })
            .await
        {
            Some(result) => result,
            None => Ok(None),
        }
    }
}

impl PgliteCore {
    pub(crate) async fn dump_data_dir(
        &self,
        max_bytes: usize,
    ) -> Result<DataDirDump, DatabaseError> {
        let _quiesce = time::timeout(self.acquire_timeout, self.quiesce.clone().write_owned())
            .await
            .map_err(|_| unavailable())?;
        let (postgres_version, tables) = archive::describe_database(&self.pool)
            .await
            .map_err(|_| unavailable())?;
        let scratch = tempfile::Builder::new()
            .prefix("rust-pglite-dump-")
            .tempdir()
            .map_err(|_| unavailable())?;
        let out_path = scratch.path().join("datadir.tar.gz");
        {
            let mut engine_guard = self.engine.lock().await;
            let Some(engine) = engine_guard.as_mut() else {
                return Err(unavailable());
            };
            let Some(control) = engine.control.as_mut() else {
                return Err(unavailable());
            };
            control
                .dump_data_dir(&out_path, max_bytes, self.acquire_timeout)
                .await?;
        }
        let bytes = tokio::fs::read(&out_path)
            .await
            .map_err(|_| unavailable())?;
        if bytes.is_empty() {
            return Err(unavailable());
        }
        if bytes.len() > max_bytes {
            return Err(DatabaseError::new(
                ErrorKind::InvalidParameters,
                Some("SIZE_LIMIT".to_owned()),
                None,
            ));
        }
        Ok(DataDirDump {
            bytes,
            tables,
            postgres_version,
        })
    }

    pub(crate) async fn stop_retaining_lease(&self) -> Result<Option<File>, DatabaseError> {
        self.pool.close().await;
        let Some(mut engine) = self.engine.lock().await.take() else {
            return Ok(None);
        };
        // Dropping the control channel closes stdin, telling `engine.mjs` to drain and shut down.
        engine.control.take();
        let Some(mut process) = engine.child.take() else {
            return Err(unavailable());
        };
        match time::timeout(CLOSED_TIMEOUT, process.wait()).await {
            Ok(Ok(status)) if status.success() => Ok(engine.lease.take()),
            _ => {
                let _ = process.kill().await;
                Err(unavailable())
            }
        }
    }
}

async fn spawn_pglite_core(
    config: Config,
    directory: String,
    lease: Option<File>,
    reporter: FailureReporter,
) -> Result<PgliteCore, DatabaseError> {
    let socket = tempfile::Builder::new()
        .prefix("rust-pglite-")
        .tempdir()
        .map_err(|_| report_open_failure(&reporter, unavailable()))?;
    let socket_path = socket.path().join(format!(".s.PGSQL.{PORT}"));
    let mut process = Command::new(&config.node)
        .env_clear()
        .current_dir(&config.engine_directory)
        .args(["--input-type=module", "--eval", include_str!("engine.mjs")])
        .arg(socket_path)
        .arg(&directory)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| report_open_failure(&reporter, unavailable()))?;
    let stdin = process
        .stdin
        .take()
        .ok_or_else(|| report_open_failure(&reporter, unavailable()))?;
    let stdout = process
        .stdout
        .take()
        .ok_or_else(|| report_open_failure(&reporter, unavailable()))?;
    let mut reader = BufReader::new(stdout);
    let mut engine = Engine {
        child: Some(process),
        control: None,
        lease,
    };
    let mut hello = [0; 6];
    time::timeout(STARTUP_TIMEOUT, reader.read_exact(&mut hello))
        .await
        .map_err(|_| report_open_failure(&reporter, unavailable()))?
        .map_err(|_| report_open_failure(&reporter, unavailable()))?;
    if &hello != b"ready\n" {
        return Err(report_open_failure(&reporter, unavailable()));
    }
    engine.control = Some(ControlChannel::new(stdin, reader));
    let pool = Postgres::open_local_socket(
        socket.path(),
        PORT,
        config.acquire_timeout,
        reporter.clone(),
    )
    .await?;
    Ok(PgliteCore {
        pool,
        data_dir: directory,
        acquire_timeout: config.acquire_timeout,
        quiesce: Arc::new(RwLock::new(())),
        engine: Mutex::new(Some(engine)),
        reporter,
        _socket: socket,
    })
}

struct QuiescedConnection {
    inner: Box<dyn Connection>,
    _guard: OwnedRwLockReadGuard<()>,
}

impl Connection for QuiescedConnection {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Postgres
    }

    fn query<'a>(
        &'a mut self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        self.inner.query(text, parameters)
    }
}

struct QuiescedTransaction {
    inner: Box<dyn Transaction>,
    _guard: OwnedRwLockReadGuard<()>,
}

impl Connection for QuiescedTransaction {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Postgres
    }

    fn query<'a>(
        &'a mut self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        self.inner.query(text, parameters)
    }
}

impl Transaction for QuiescedTransaction {
    fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn Transaction + '_>> {
        self.inner.begin_nested()
    }

    fn commit<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        let QuiescedTransaction { inner, _guard } = *self;
        Box::pin(async move {
            let _guard = _guard;
            inner.commit().await
        })
    }

    fn rollback<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        let QuiescedTransaction { inner, _guard } = *self;
        Box::pin(async move {
            let _guard = _guard;
            inner.rollback().await
        })
    }
}

impl Database for Pglite {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Postgres
    }

    fn query<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(async move {
            let _guard = self.read_quiesce().await?;
            let core = self.lease.get();
            if parameters.is_empty() && split_sql_statements(text).len() > 1 {
                return exec_sql(&core.pool, text).await;
            }
            core.pool.query(text, parameters).await
        })
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        Box::pin(async move {
            let guard = self.read_quiesce().await?;
            let inner = self.lease.get().pool.connect().await?;
            Ok(Box::new(QuiescedConnection {
                inner,
                _guard: guard,
            }) as Box<dyn Connection>)
        })
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        Box::pin(async move {
            let guard = self.read_quiesce().await?;
            let inner = self.lease.get().pool.begin().await?;
            Ok(Box::new(QuiescedTransaction {
                inner,
                _guard: guard,
            }) as Box<dyn Transaction>)
        })
    }

    fn begin_schema<'a>(&'a self, resource: &'a str) -> DatabaseFuture<'a, Box<dyn Transaction>> {
        Box::pin(async move {
            let guard = self.read_quiesce().await?;
            let inner = self.lease.get().pool.begin_schema(resource).await?;
            Ok(Box::new(QuiescedTransaction {
                inner,
                _guard: guard,
            }) as Box<dyn Transaction>)
        })
    }

    fn schema_query<'a>(
        &'a self,
        resource: &'a str,
        text: &'a str,
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(async move {
            let _guard = self.read_quiesce().await?;
            self.lease.get().pool.schema_query(resource, text).await
        })
    }

    fn stats(&self) -> Option<PoolStats> {
        if self.lease.is_released() {
            return None;
        }
        self.lease.get().pool.stats()
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async {
            let _ = self
                .lease
                .release(|core| async move {
                    let _ = core.stop_retaining_lease().await;
                })
                .await;
        })
    }
}

impl Migrator for Pglite {
    fn migrate<'a>(&'a self, plan: &'a MigrationPlan) -> MigrationFuture<'a> {
        Box::pin(async move {
            let _guard = self
                .read_quiesce()
                .await
                .map_err(molecule_api::database::migration::MigrationError::Database)?;
            self.lease.get().pool.migrate(plan).await
        })
    }
}

pub(crate) async fn persistent_directory(
    directory: &Path,
) -> Result<(String, Option<File>), DatabaseError> {
    let target = canonicalize_data_dir(directory).await?;
    let lease = acquire_directory_lease(&target)?;
    Ok((path_string(&target)?.to_owned(), Some(lease)))
}

fn report_open_failure(reporter: &FailureReporter, error: DatabaseError) -> DatabaseError {
    reporter.record(
        Operation::Open,
        error.kind(),
        error.code().map(str::to_owned),
    );
    error
}

fn report_query_failure(reporter: &FailureReporter, error: DatabaseError) -> DatabaseError {
    reporter.record(
        Operation::Query,
        error.kind(),
        error.code().map(str::to_owned),
    );
    error
}

fn unavailable() -> DatabaseError {
    DatabaseError::new(ErrorKind::Connection, None, None)
}

fn path_string(path: &Path) -> Result<&str, DatabaseError> {
    path.to_str()
        .ok_or_else(|| DatabaseError::new(ErrorKind::InvalidParameters, None, None))
}
