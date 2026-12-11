//! A single SQLx connection to an isolated PGlite WebAssembly engine.

#![cfg(unix)]

pub mod archive;

use std::{
    fs::File,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    process::Stdio,
    time::Duration,
};

use molecule_api::{
    database::{
        Connection, Database, DatabaseError, DatabaseFuture, ErrorKind, Parameter, PoolStats,
        QueryResult, Transaction,
        migration::{MigrationFuture, MigrationPlan, Migrator},
        sql_compatibility::{SqlCapabilities, SqlCapability, SqlFeature},
    },
    secrets::{Definition, Definitions, SecretValue},
};
use molecule_api_sqlx::{FailureReporter, Operation, Postgres};
use rustix::fs::{FlockOperation, Mode, OFlags, flock, open};
use tokio::{
    io::AsyncReadExt,
    process::{Child, Command},
    sync::Mutex,
    time,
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

pub struct Pglite {
    pool: Postgres,
    data_dir: String,
    engine: Mutex<Option<Engine>>,
    _socket: tempfile::TempDir,
}

struct Engine {
    child: Option<Child>,
    lease: Option<File>,
}

impl Drop for Engine {
    fn drop(&mut self) {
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
        &self.data_dir
    }

    pub async fn open(config: Config, reporter: FailureReporter) -> Result<Self, DatabaseError> {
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
        let (directory, lease) = match config.data_directory {
            Some(directory) => persistent_directory(&directory)
                .await
                .map_err(|err| report_open_failure(&reporter, err))?,
            None => (MEMORY_DATA_DIR.into(), None),
        };
        let socket = tempfile::Builder::new()
            .prefix("rust-pglite-")
            .tempdir()
            .map_err(|_| report_open_failure(&reporter, unavailable()))?;
        let socket_path = socket.path().join(format!(".s.PGSQL.{PORT}"));
        let process = Command::new(&config.node)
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
        let mut engine = Engine {
            child: Some(process),
            lease,
        };
        let mut output = engine
            .child
            .as_mut()
            .and_then(|child| child.stdout.take())
            .ok_or_else(|| report_open_failure(&reporter, unavailable()))?;
        let mut hello = [0; 6];
        time::timeout(STARTUP_TIMEOUT, output.read_exact(&mut hello))
            .await
            .map_err(|_| report_open_failure(&reporter, unavailable()))?
            .map_err(|_| report_open_failure(&reporter, unavailable()))?;
        if &hello != b"ready\n" {
            return Err(report_open_failure(&reporter, unavailable()));
        }
        let pool =
            Postgres::open_local_socket(socket.path(), PORT, config.acquire_timeout, reporter)
                .await?;
        Ok(Self {
            pool,
            data_dir: directory,
            engine: Mutex::new(Some(engine)),
            _socket: socket,
        })
    }

    async fn stop_retaining_lease(&self) -> Result<Option<File>, DatabaseError> {
        self.pool.close().await;
        let Some(mut engine) = self.engine.lock().await.take() else {
            return Ok(None);
        };
        let Some(mut process) = engine.child.take() else {
            return Err(unavailable());
        };
        drop(process.stdin.take());
        match time::timeout(CLOSED_TIMEOUT, process.wait()).await {
            Ok(Ok(status)) if status.success() => Ok(engine.lease.take()),
            _ => {
                let _ = process.kill().await;
                Err(unavailable())
            }
        }
    }
}

impl Database for Pglite {
    fn query<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        self.pool.query(text, parameters)
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        self.pool.connect()
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        self.pool.begin()
    }

    fn begin_schema<'a>(&'a self, resource: &'a str) -> DatabaseFuture<'a, Box<dyn Transaction>> {
        self.pool.begin_schema(resource)
    }

    fn schema_query<'a>(
        &'a self,
        resource: &'a str,
        text: &'a str,
    ) -> DatabaseFuture<'a, QueryResult> {
        self.pool.schema_query(resource, text)
    }

    fn stats(&self) -> Option<PoolStats> {
        self.pool.stats()
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async {
            let _ = self.stop_retaining_lease().await;
        })
    }
}

impl Migrator for Pglite {
    fn migrate<'a>(&'a self, plan: &'a MigrationPlan) -> MigrationFuture<'a> {
        self.pool.migrate(plan)
    }
}

async fn persistent_directory(directory: &Path) -> Result<(String, Option<File>), DatabaseError> {
    let name = directory.file_name().ok_or_else(unavailable)?;
    let parent = directory.parent().ok_or_else(unavailable)?;
    tokio::fs::create_dir_all(parent)
        .await
        .map_err(|_| unavailable())?;
    let canonical_parent = tokio::fs::canonicalize(parent)
        .await
        .map_err(|_| unavailable())?;
    let target = canonical_parent.join(name);
    match tokio::fs::symlink_metadata(&target).await {
        Ok(meta) if meta.is_dir() => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        _ => return Err(unavailable()),
    }
    let mut lease_name = name.to_owned();
    lease_name.push(".molecule-rust-pglite.lock");
    let lease = open(
        canonical_parent.join(lease_name),
        OFlags::WRONLY | OFlags::CREATE | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
        Mode::RUSR | Mode::WUSR,
    )
    .map_err(|_| unavailable())?;
    let lease = File::from(lease);
    if !lease.metadata().is_ok_and(|meta| meta.is_file()) {
        return Err(unavailable());
    }
    flock(&lease, FlockOperation::NonBlockingLockExclusive).map_err(|_| unavailable())?;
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

fn unavailable() -> DatabaseError {
    DatabaseError::new(ErrorKind::Connection, None, None)
}

fn path_string(path: &Path) -> Result<&str, DatabaseError> {
    path.to_str()
        .ok_or_else(|| DatabaseError::new(ErrorKind::InvalidParameters, None, None))
}
