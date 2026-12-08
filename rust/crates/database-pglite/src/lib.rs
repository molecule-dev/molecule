//! A single SQLx connection to an isolated PGlite WebAssembly engine.

#![cfg(unix)]

use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    process::Stdio,
    time::Duration,
};

use molecule_api::database::{
    Connection, Database, DatabaseError, DatabaseFuture, ErrorKind, Parameter, QueryResult,
    Transaction,
};
use molecule_api_sqlx::{FailureReporter, Postgres};
use tokio::{
    io::AsyncReadExt,
    process::{Child, Command},
    sync::Mutex,
    time,
};

const PORT: u16 = 5432;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const CLOSED_TIMEOUT: Duration = Duration::from_secs(5);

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
    process: Mutex<Option<Child>>,
    _socket: tempfile::TempDir,
}

impl Pglite {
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
        let directory = match config.data_directory {
            Some(directory) => path_string(&directory)?.to_owned(),
            None => "memory://".into(),
        };
        let socket = tempfile::Builder::new()
            .prefix("rust-pglite-")
            .tempdir()
            .map_err(|_| unavailable())?;
        let socket_path = socket.path().join(format!(".s.PGSQL.{PORT}"));
        let mut process = Command::new(&config.node)
            .env_clear()
            .current_dir(&config.engine_directory)
            .args(["--input-type=module", "--eval", include_str!("engine.mjs")])
            .arg(socket_path)
            .arg(directory)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| unavailable())?;
        let mut output = process.stdout.take().ok_or_else(unavailable)?;
        let mut hello = [0; 6];
        time::timeout(STARTUP_TIMEOUT, output.read_exact(&mut hello))
            .await
            .map_err(|_| unavailable())?
            .map_err(|_| unavailable())?;
        if &hello != b"ready\n" {
            return Err(unavailable());
        }
        let pool =
            Postgres::open_local_socket(socket.path(), PORT, config.acquire_timeout, reporter)
                .await?;
        Ok(Self {
            pool,
            process: Mutex::new(Some(process)),
            _socket: socket,
        })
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

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async {
            let mut owned = self.process.lock().await;
            self.pool.close().await;
            if let Some(mut process) = owned.take() {
                drop(process.stdin.take());
                if time::timeout(CLOSED_TIMEOUT, process.wait()).await.is_err() {
                    let _ = process.kill().await;
                }
            }
        })
    }
}

fn unavailable() -> DatabaseError {
    DatabaseError::new(ErrorKind::Connection, None, None)
}

fn path_string(path: &Path) -> Result<&str, DatabaseError> {
    path.to_str()
        .ok_or_else(|| DatabaseError::new(ErrorKind::InvalidParameters, None, None))
}
