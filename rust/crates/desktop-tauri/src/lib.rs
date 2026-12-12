//! Embedded loopback Molecule Axum API runtime and Tauri v2 desktop bridge.
//!
//! This crate starts a full Molecule Axum API (SQLite, migrations, authentication, device
//! sessions, health probes, and graceful shutdown) bound strictly to `127.0.0.1` inside a
//! desktop process without pulling GTK or WebKit link dependencies into workspace tests.

pub mod manifest;
pub mod paths;
pub mod security;

use std::{
    collections::BTreeMap,
    fmt,
    future::Future,
    io,
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
    time::Duration,
};

use axum::{Router, middleware};
use molecule_api::{
    bond::Registry,
    database::{
        Database, DatabaseError,
        migration::{MIGRATOR, MigrationError, MigrationSummary},
    },
    middleware::cors::CORS,
    process_lifecycle::{Check, Hook, LifecycleClient, PROCESS_LIFECYCLE, Phase, ShutdownReport},
    secrets::SecretValue,
    server::Readiness,
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_config_env::Env;
use molecule_api_process_lifecycle_axum::{Lifecycle, Options as LifecycleOptions, serve};
use molecule_api_runtime_defaults::{
    App, Error as RuntimeError, Options as RuntimeOptions, Profile, SESSION_KEY,
    migrate::create_migrator,
};
use molecule_api_sqlx::{FailureReporter, Sqlite, SqliteSettings};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::oneshot,
    task::JoinHandle,
    time::timeout,
};

pub use manifest::{
    DEFAULT_DESKTOP_CSP, DesktopBridgeInfo, TAURI_CAPABILITY_SCHEMA, TAURI_CONFIG_SCHEMA,
    TauriAppConfig, TauriBuildConfig, TauriBundleConfig, TauriCapability, TauriConfig,
    TauriSecurityConfig, TauriWindowConfig, validate_bundle_identifier,
};
pub use paths::{
    TargetOs, ensure_private_dir, generate_random_hex_key, load_or_create_session_key,
    resolve_data_dir, resolve_data_dir_for, validate_app_dir_name,
};
pub use security::{
    DEFAULT_TAURI_ORIGINS, DESKTOP_TOKEN_HEADER, OriginPolicy, generate_desktop_token,
    is_loopback_origin, is_tauri_origin, verify_desktop_token,
};

use security::{
    DesktopOriginState, DesktopTokenState, enforce_desktop_origin, enforce_desktop_token,
};

/// Custom route extension hook receiving the bonded registry and initialized [`Auth`] resource.
pub type ExtraRoutesBuilder =
    Box<dyn FnOnce(Arc<Registry>, Auth) -> Result<Router, DesktopError> + Send>;

/// Errors returned while configuring, starting, or shutting down an embedded desktop server.
#[derive(Debug)]
pub enum DesktopError {
    InvalidAppDirectory(String),
    InvalidIdentifier(String),
    MissingHomeDirectory,
    RandomSourceUnavailable,
    Io(io::Error),
    Database(DatabaseError),
    Migration(MigrationError),
    Runtime(RuntimeError),
    ServerJoin(String),
    Custom(String),
}

impl fmt::Display for DesktopError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidAppDirectory(name) => {
                write!(
                    formatter,
                    "invalid desktop application directory name: {name}"
                )
            }
            Self::InvalidIdentifier(id) => {
                write!(formatter, "invalid Tauri bundle identifier: {id}")
            }
            Self::MissingHomeDirectory => {
                formatter.write_str("could not resolve a platform data directory from environment")
            }
            Self::RandomSourceUnavailable => {
                formatter.write_str("operating system randomness source is unavailable")
            }
            Self::Io(error) => error.fmt(formatter),
            Self::Database(error) => error.fmt(formatter),
            Self::Migration(error) => error.fmt(formatter),
            Self::Runtime(error) => error.fmt(formatter),
            Self::ServerJoin(detail) => write!(formatter, "desktop server task failed: {detail}"),
            Self::Custom(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for DesktopError {}

/// Configuration for an embedded loopback Molecule desktop API server.
pub struct DesktopServerConfig {
    pub app_name: String,
    pub identifier: String,
    /// Loopback port on `127.0.0.1`. `0` (default) lets the OS assign a free ephemeral port.
    pub bind_port: u16,
    /// Explicit local data directory. When `None`, resolved from XDG / macOS App Support / AppData.
    pub data_dir: Option<PathBuf>,
    /// Explicit SQLite database file path or `:memory:`. Defaults to `<data_dir>/app.sqlite3`.
    pub database_path: Option<PathBuf>,
    /// Optional primary SQL migrations directory applied on startup before accepting traffic.
    pub migrations_dir: Option<PathBuf>,
    /// Optional extra SQL migration directories applied after `migrations_dir`.
    pub extra_migration_dirs: Vec<PathBuf>,
    /// Optional persistent JWT signing secret. Defaults to `<data_dir>/.session-key`.
    pub session_key: Option<String>,
    /// Optional per-launch desktop session token checked via `X-Molecule-Desktop-Token`.
    pub desktop_session_token: Option<String>,
    /// Whether to generate a random per-launch desktop session token at startup.
    pub generate_desktop_token: bool,
    /// Additional allowed CORS / auth origins beyond loopback and Tauri WebView origins.
    pub allowed_origins: Vec<String>,
    /// Whether loopback HTTP/HTTPS origins (`localhost`, `127.0.0.1`, `[::1]`) are allowed.
    pub allow_loopback_origins: bool,
    /// Whether Tauri v2 WebView origins (`tauri://localhost`, `http(s)://tauri.localhost`) are allowed.
    pub allow_tauri_origins: bool,
    /// Runtime profile (`Standard` uses bcrypt + HS256; `Portable` uses scrypt + WebCrypto JWT).
    pub profile: Profile,
    /// Optional extra environment overrides exposed through Molecule's `CONFIG` bond.
    pub extra_env: BTreeMap<String, String>,
    extra_routes: Option<ExtraRoutesBuilder>,
}

impl Default for DesktopServerConfig {
    fn default() -> Self {
        Self::for_app("Molecule Desktop", "dev.molecule.desktop")
    }
}

impl DesktopServerConfig {
    /// Build a default loopback configuration for a named desktop app and bundle identifier.
    #[must_use]
    pub fn for_app(app_name: impl Into<String>, identifier: impl Into<String>) -> Self {
        Self {
            app_name: app_name.into(),
            identifier: identifier.into(),
            bind_port: 0,
            data_dir: None,
            database_path: None,
            migrations_dir: None,
            extra_migration_dirs: Vec::new(),
            session_key: None,
            desktop_session_token: None,
            generate_desktop_token: false,
            allowed_origins: Vec::new(),
            allow_loopback_origins: true,
            allow_tauri_origins: true,
            profile: Profile::Standard,
            extra_env: BTreeMap::new(),
            extra_routes: None,
        }
    }

    /// Bind a specific loopback port (`127.0.0.1:<port>`); `0` selects an ephemeral OS port.
    #[must_use]
    pub fn with_bind_port(mut self, port: u16) -> Self {
        self.bind_port = port;
        self
    }

    /// Override the resolved local data directory.
    #[must_use]
    pub fn with_data_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.data_dir = Some(dir.into());
        self
    }

    /// Override the SQLite database file path (or pass `":memory:"` for an ephemeral database).
    #[must_use]
    pub fn with_database_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.database_path = Some(path.into());
        self
    }

    /// Apply SQL migrations from `dir` on startup before accepting HTTP requests.
    #[must_use]
    pub fn with_migrations_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.migrations_dir = Some(dir.into());
        self
    }

    /// Require a specific per-launch desktop session token on all `/api/*` requests.
    #[must_use]
    pub fn with_desktop_token(mut self, token: impl Into<String>) -> Self {
        self.desktop_session_token = Some(token.into());
        self.generate_desktop_token = false;
        self
    }

    /// Generate a fresh random per-launch desktop session token on startup.
    #[must_use]
    pub fn with_generated_desktop_token(mut self) -> Self {
        self.desktop_session_token = None;
        self.generate_desktop_token = true;
        self
    }

    /// Override the persistent JWT HMAC signing key.
    #[must_use]
    pub fn with_session_key(mut self, key: impl Into<String>) -> Self {
        self.session_key = Some(key.into());
        self
    }

    /// Add an explicitly allowed origin to both CORS and auth cookie CSRF validation.
    #[must_use]
    pub fn with_allowed_origin(mut self, origin: impl Into<String>) -> Self {
        self.allowed_origins.push(origin.into());
        self
    }

    /// Mount additional `/api/*` routes built with the server's bonded registry and [`Auth`].
    #[must_use]
    pub fn with_routes<F>(mut self, builder: F) -> Self
    where
        F: FnOnce(Arc<Registry>, Auth) -> Result<Router, DesktopError> + Send + 'static,
    {
        self.extra_routes = Some(Box::new(builder));
        self
    }

    /// Generate a matching typed Tauri v2 [`TauriConfig`] for this desktop server configuration.
    pub fn tauri_config(&self) -> Result<TauriConfig, DesktopError> {
        TauriConfig::molecule_default(self.app_name.clone(), self.identifier.clone())
    }
}

/// Entrypoint for booting an embedded loopback Molecule API inside a Tauri v2 desktop app.
pub struct DesktopServer;

impl DesktopServer {
    /// Start the embedded Molecule API on `127.0.0.1:<bind_port>` (default `127.0.0.1:0`).
    ///
    /// Startup order:
    /// 1. Validate the bundle identifier and resolve/create the private local data directory.
    /// 2. Open SQLite (`WAL` + `foreign_keys = ON`) and bond `DATABASE` + `MIGRATOR`.
    /// 3. Apply configured SQL migrations before accepting traffic.
    /// 4. Bind strictly to `127.0.0.1:<bind_port>` (never a LAN interface).
    /// 5. Wire Molecule auth/resource routes, loopback CORS, optional per-launch desktop session
    ///    token enforcement, and process lifecycle probes/hooks.
    /// 6. Spawn the Axum server task and return [`DesktopServerHandle`].
    pub async fn start(config: DesktopServerConfig) -> Result<DesktopServerHandle, DesktopError> {
        validate_bundle_identifier(&config.identifier)?;

        let in_memory = config
            .database_path
            .as_ref()
            .is_some_and(|path| path.as_os_str().is_empty() || path.as_os_str() == ":memory:");

        let data_dir = match config.data_dir {
            Some(dir) => {
                ensure_private_dir(&dir).map_err(DesktopError::Io)?;
                dir
            }
            None => {
                let resolved = resolve_data_dir(&config.identifier)?;
                if !in_memory {
                    ensure_private_dir(&resolved).map_err(DesktopError::Io)?;
                }
                resolved
            }
        };

        let database_path = config
            .database_path
            .unwrap_or_else(|| data_dir.join("app.sqlite3"));

        let session_key = match config.session_key {
            Some(key) => key,
            None if in_memory => generate_random_hex_key()?,
            None => load_or_create_session_key(&data_dir)?,
        };

        let desktop_token = if let Some(token) = config.desktop_session_token {
            Some(token)
        } else if config.generate_desktop_token {
            Some(generate_desktop_token()?)
        } else {
            None
        };

        let sqlite = Arc::new(
            Sqlite::open_path(
                &database_path,
                SqliteSettings::default(),
                FailureReporter::default(),
            )
            .await
            .map_err(DesktopError::Database)?,
        );

        // Bind strictly to IPv4 loopback (127.0.0.1) so the embedded API is never exposed on LAN.
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, config.bind_port)))
            .await
            .map_err(DesktopError::Io)?;
        let addr = listener.local_addr().map_err(DesktopError::Io)?;

        let mut env_values = BTreeMap::from([
            (SESSION_KEY.to_owned(), SecretValue::new(session_key)),
            ("NODE_ENV".to_owned(), SecretValue::new("development")),
            (
                "SQLITE_PATH".to_owned(),
                SecretValue::new(database_path.display().to_string()),
            ),
        ]);
        for (key, value) in config.extra_env {
            env_values.insert(key, SecretValue::new(value));
        }
        let env_config = Arc::new(
            Env::from_values(env_values)
                .map_err(|error| DesktopError::Custom(error.to_string()))?,
        );

        let app = App::new(RuntimeOptions {
            profile: config.profile,
            config: env_config,
            database: Some(sqlite.clone()),
            ..RuntimeOptions::default()
        })
        .map_err(DesktopError::Runtime)?;

        let bonds = app.bonds();
        bonds.bond(MIGRATOR, sqlite.clone());

        let origin_policy = OriginPolicy::new(
            config.allow_loopback_origins,
            config.allow_tauri_origins,
            config.allowed_origins,
        );
        bonds.bond(CORS, Arc::new(origin_policy.to_cors()));

        let lifecycle = Arc::new(Lifecycle::new(LifecycleOptions {
            consecutive_ready_passes: std::num::NonZeroUsize::new(1).expect("non-zero"),
            ..LifecycleOptions::default()
        }));
        bonds.bond(PROCESS_LIFECYCLE, lifecycle.clone());

        let lifecycle_client = LifecycleClient::new(&bonds);
        let probe_db = sqlite.clone();
        let _readiness_reg = lifecycle_client.register_readiness_check(Check {
            name: "sqlite".to_owned(),
            timeout: None,
            critical: true,
            run: Arc::new(move || {
                let db = probe_db.clone();
                Box::pin(async move { db.query("SELECT 1", &[]).await.is_ok().into() })
            }),
        });
        let close_db = sqlite.clone();
        let _shutdown_reg = lifecycle_client.register_shutdown_hook(Hook {
            name: "sqlite-close".to_owned(),
            timeout: None,
            order: 100,
            run: Arc::new(move |_| {
                let db = close_db.clone();
                Box::pin(async move {
                    db.close().await;
                    Ok(())
                })
            }),
        });

        let migration_summary = if let Some(migrations_dir) = config.migrations_dir {
            let migrator = create_migrator(
                Arc::clone(&bonds),
                migrations_dir,
                config.extra_migration_dirs,
            );
            migrator.run().await.map_err(DesktopError::Migration)?
        } else {
            MigrationSummary::default()
        };

        let auth_config = AuthConfig {
            secure_cookies: false,
            trusted_origins: origin_policy.trusted_auth_origins(addr.port()),
            application_name: config.app_name.replace(':', " "),
            allow_cookie_session: Some(true),
            ..AuthConfig::default()
        };

        let mut api_routes = app
            .resource_routes(auth_config)
            .await
            .map_err(DesktopError::Runtime)?;

        if let Some(extra_routes) = config.extra_routes {
            let auth = app
                .auth(AuthConfig {
                    secure_cookies: false,
                    trusted_origins: origin_policy.trusted_auth_origins(addr.port()),
                    application_name: config.app_name.replace(':', " "),
                    allow_cookie_session: Some(true),
                    ..AuthConfig::default()
                })
                .await
                .map_err(DesktopError::Runtime)?;
            let extra = extra_routes(Arc::clone(&bonds), auth)?;
            api_routes = api_routes.merge(extra);
        }

        let token_state = DesktopTokenState {
            desktop_token: desktop_token.as_deref().map(Arc::<str>::from),
        };
        let protected_api = api_routes.layer(middleware::from_fn_with_state(
            token_state,
            enforce_desktop_token,
        ));

        let readiness: Arc<dyn Readiness> = Arc::new(SqliteReadiness(sqlite));
        let origin_state = DesktopOriginState {
            origins: origin_policy,
        };
        let router = app
            .router(protected_api, Router::new(), readiness, false)
            .map_err(DesktopError::Runtime)?
            .layer(middleware::from_fn_with_state(
                origin_state,
                enforce_desktop_origin,
            ));

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<Option<Arc<str>>>();
        let serve_lifecycle = lifecycle.clone();
        let server_task = tokio::spawn(async move {
            serve(
                listener,
                router,
                serve_lifecycle,
                async move { shutdown_rx.await.ok().flatten() },
                Duration::ZERO,
            )
            .await
        });

        Ok(DesktopServerHandle {
            addr,
            data_dir,
            database_path,
            desktop_token,
            bonds,
            lifecycle,
            migration_summary,
            shutdown_tx: Some(shutdown_tx),
            server_task: Some(server_task),
        })
    }
}

/// Live handle to an embedded loopback Molecule API server.
///
/// Dropping the handle triggers graceful shutdown automatically so no loopback port leaks if
/// the desktop window exits abruptly.
pub struct DesktopServerHandle {
    addr: SocketAddr,
    data_dir: PathBuf,
    database_path: PathBuf,
    desktop_token: Option<String>,
    bonds: Arc<Registry>,
    lifecycle: Arc<Lifecycle>,
    migration_summary: MigrationSummary,
    shutdown_tx: Option<oneshot::Sender<Option<Arc<str>>>>,
    server_task: Option<JoinHandle<io::Result<ShutdownReport>>>,
}

impl DesktopServerHandle {
    /// The bound loopback socket address (`127.0.0.1:<port>`).
    #[must_use]
    pub const fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// The bound loopback TCP port.
    #[must_use]
    pub const fn port(&self) -> u16 {
        self.addr.port()
    }

    /// The base loopback URL (`http://127.0.0.1:<port>`).
    #[must_use]
    pub fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// The Molecule API base URL (`http://127.0.0.1:<port>/api`).
    #[must_use]
    pub fn api_url(&self) -> String {
        format!("http://{}/api", self.addr)
    }

    /// The health endpoint URL (`http://127.0.0.1:<port>/health`).
    #[must_use]
    pub fn health_url(&self) -> String {
        format!("http://{}/health", self.addr)
    }

    /// Resolved private local data directory for this desktop app instance.
    #[must_use]
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Resolved SQLite database path (or `:memory:`).
    #[must_use]
    pub fn database_path(&self) -> &Path {
        &self.database_path
    }

    /// Per-launch desktop session token, if enabled.
    #[must_use]
    pub fn desktop_token(&self) -> Option<&str> {
        self.desktop_token.as_deref()
    }

    /// Serializable bridge metadata ready to return from a Tauri v2 IPC command.
    #[must_use]
    pub fn bridge_info(&self) -> DesktopBridgeInfo {
        DesktopBridgeInfo::new(
            self.port(),
            self.desktop_token.clone(),
            self.data_dir.display().to_string(),
            self.database_path.display().to_string(),
        )
    }

    /// The application's Molecule bond registry.
    #[must_use]
    pub fn bonds(&self) -> Arc<Registry> {
        Arc::clone(&self.bonds)
    }

    /// The process lifecycle managing readiness probes and shutdown hooks.
    #[must_use]
    pub fn lifecycle(&self) -> Arc<Lifecycle> {
        Arc::clone(&self.lifecycle)
    }

    /// Migrations applied during startup.
    #[must_use]
    pub fn migration_summary(&self) -> &MigrationSummary {
        &self.migration_summary
    }

    /// Probe `GET /health` over loopback TCP and return `true` when the server responds HTTP 200.
    pub async fn is_healthy(&self) -> bool {
        let addr = self.addr;
        let probe = async move {
            let mut stream = TcpStream::connect(addr).await.ok()?;
            let request = format!(
                "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
                addr.port()
            );
            stream.write_all(request.as_bytes()).await.ok()?;
            let mut response = Vec::with_capacity(256);
            stream.read_to_end(&mut response).await.ok()?;
            let head = std::str::from_utf8(&response).ok()?;
            Some(head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200"))
        };
        matches!(timeout(Duration::from_secs(2), probe).await, Ok(Some(true)))
    }

    /// Gracefully drain active HTTP connections, run shutdown hooks (closing SQLite), and stop.
    pub async fn shutdown(mut self) -> Result<ShutdownReport, DesktopError> {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(Some(Arc::from("desktop-shutdown")));
        }
        let Some(task) = self.server_task.take() else {
            return Ok(ShutdownReport {
                state: Phase::Stopped,
                reason: None,
                duration_ms: 0,
                in_flight_at_start: 0,
                hooks: Vec::new(),
            });
        };
        let result = task
            .await
            .map_err(|error| DesktopError::ServerJoin(error.to_string()))?;
        result.map_err(DesktopError::Io)
    }
}

impl Drop for DesktopServerHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(Some(Arc::from("desktop-drop")));
        }
    }
}

struct SqliteReadiness(Arc<Sqlite>);

impl Readiness for SqliteReadiness {
    fn is_ready(&self) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        Box::pin(async move { self.0.query("SELECT 1", &[]).await.is_ok() })
    }
}

/// Run an embedded desktop server until `shutdown_signal` resolves, printing its bound URL when
/// ready and draining cleanly on shutdown.
pub async fn run_until_shutdown(
    config: DesktopServerConfig,
    shutdown_signal: impl Future<Output = ()>,
) -> Result<ShutdownReport, DesktopError> {
    use std::io::Write;
    let handle = DesktopServer::start(config).await?;
    println!("MOLECULE_DESKTOP_URL={}", handle.url());
    let _ = io::stdout().flush();
    shutdown_signal.await;
    handle.shutdown().await
}

/// Wait for `SIGINT` (Ctrl-C) or `SIGTERM` on Unix so a standalone desktop API exits cleanly.
pub async fn ctrl_c_or_terminate() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate =
            signal(SignalKind::terminate()).expect("install SIGTERM signal handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
