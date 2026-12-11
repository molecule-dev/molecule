//! Native PostgreSQL queries, SQLSTATE errors and transactional connection leases.

use std::fmt::Write as _;
use std::net::{IpAddr, Ipv4Addr};
use std::num::NonZeroU32;
#[cfg(unix)]
use std::path::Path;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime, NaiveTime, SecondsFormat, Utc};
use futures_util::TryStreamExt;
use molecule_api::config::ConfigProvider;
use molecule_api::database::{
    Cell, DatabaseConfig, DatabaseError, DatabaseProvider, DatabaseSsl, ErrorKind, Field,
    Parameter, ParameterType, QueryResult, Row,
    sql_compatibility::{SqlCapabilities, SqlCapability, SqlFeature},
};
use molecule_api::process_lifecycle::{LifecycleClient, Unregister};
use molecule_api::secrets::{ConfigNotConfigured, Definition, Definitions, SecretValue};
use serde_json::{Map, Value};
use sqlx::postgres::{
    PgColumn, PgConnectOptions, PgPool, PgPoolOptions, PgRow, PgSslMode, PgTypeInfo, PgTypeKind,
    PgValueFormat, PgValueRef,
    types::{Oid, PgCircle, PgInterval, PgPoint},
};
use sqlx::{
    Column, ConnectOptions, Connection as _, Either, Executor, Row as _, Statement as _, Type,
    TypeInfo, ValueRef,
};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::FailureReporter;
use crate::adapter::{ActiveTransactions, implement_pool, register_database_lifecycle};

mod binary_array;
mod geometry;
mod identifiers;
mod inspection;
mod network_array;
mod numeric;
mod ranges;
mod setup;

pub use inspection::{InspectionAccess, InspectionOptions, InspectionResult};
pub use setup::{PostgresSetupError, PostgresSetupFileError, PostgresSetupOptions};

/// PostgreSQL pool using native numbered parameters.
#[derive(Clone)]
pub struct Postgres {
    pool: PgPool,
    reporter: FailureReporter,
    active_transactions: ActiveTransactions,
}

struct ConfiguredPostgresPoolInner {
    config: Arc<dyn ConfigProvider>,
    reporter: FailureReporter,
    connection: Mutex<Option<Arc<Postgres>>>,
}

/// An application-scoped PostgreSQL pool resolved after configuration is available.
#[derive(Clone)]
pub struct ConfiguredPostgresPool {
    inner: Arc<ConfiguredPostgresPoolInner>,
}

impl ConfiguredPostgresPool {
    pub fn new(config: Arc<dyn ConfigProvider>, reporter: FailureReporter) -> Self {
        Self {
            inner: Arc::new(ConfiguredPostgresPoolInner {
                config,
                reporter,
                connection: Mutex::new(None),
            }),
        }
    }

    /// Whether the configured pool has opened and can still lease connections.
    pub async fn is_open(&self) -> bool {
        self.inner
            .connection
            .lock()
            .await
            .as_ref()
            .is_some_and(|database| !database.pool.is_closed())
    }

    /// Open the configured target on first use and reuse it until it closes.
    pub async fn pool(&self) -> Result<Arc<Postgres>, DatabaseError> {
        let mut connection = self.inner.connection.lock().await;
        if let Some(pool) = connection
            .as_ref()
            .filter(|database| !database.pool.is_closed())
        {
            return Ok(pool.clone());
        }
        let url = self
            .inner
            .config
            .get("DATABASE_URL")
            .filter(|value| !value.expose().trim().is_empty())
            .ok_or_else(|| {
                let reason = ConfigNotConfigured::new(
                    "DATABASE_URL",
                    Some("the PostgreSQL database connection"),
                );
                self.inner.reporter.driver(
                    Operation::Open,
                    sqlx::Error::Configuration(Box::new(reason)),
                )
            })?;
        let settings = PostgresSettings::from_config(self.inner.config.as_ref())?;
        let root = self.inner.config.get("PGSSLROOTCERT");
        let reject_unauthorized = self
            .inner
            .config
            .get("DATABASE_SSL_REJECT_UNAUTHORIZED")
            .map(|value| value.expose().trim().to_owned());
        let options = connection_options_with_tls(
            url.expose(),
            root.as_ref().map(SecretValue::expose),
            reject_unauthorized.as_deref(),
        )
        .map_err(|error| self.inner.reporter.driver(Operation::Open, error))?;
        let pool =
            Arc::new(Postgres::connect(options, settings, self.inner.reporter.clone()).await?);
        *connection = Some(pool.clone());
        Ok(pool)
    }

    /// Release the current pool without opening an unused connection.
    pub async fn close(&self) {
        let mut connection = self.inner.connection.lock().await;
        if let Some(database) = connection.take() {
            database.pool.close().await;
        }
    }

    /// Readiness probes the live server. Ordered shutdown releases the shared pool.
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

impl Database for ConfiguredPostgresPool {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Postgres
    }

    fn query<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(async move {
            let pool = self.pool().await?;
            pool.query(text, parameters).await
        })
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        Box::pin(async move {
            let pool = self.pool().await?;
            pool.connect().await
        })
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        Box::pin(async move {
            let pool = self.pool().await?;
            pool.begin().await
        })
    }

    fn begin_schema<'a>(&'a self, resource: &'a str) -> DatabaseFuture<'a, Box<dyn Transaction>> {
        Box::pin(async move {
            let pool = self.pool().await?;
            pool.begin_schema(resource).await
        })
    }

    fn schema_query<'a>(
        &'a self,
        resource: &'a str,
        text: &'a str,
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(async move {
            let pool = self.pool().await?;
            pool.schema_query(resource, text).await
        })
    }

    fn stats(&self) -> Option<PoolStats> {
        self.inner.connection.try_lock().ok().and_then(|guard| {
            guard
                .as_ref()
                .filter(|database| !database.pool.is_closed())
                .and_then(|database| database.stats())
        })
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(self.close())
    }
}

impl DatabaseProvider for ConfiguredPostgresPool {
    fn pool(&self) -> Arc<dyn Database> {
        Arc::new(self.clone())
    }

    fn create_pool(&self, config: DatabaseConfig) -> Result<Arc<dyn Database>, DatabaseError> {
        Postgres::from_config(config, self.inner.reporter.clone())
    }
}

/// Connection limits and pool timeouts for a PostgreSQL bond.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PostgresSettings {
    pub max_connections: NonZeroU32,
    pub acquire_timeout: Duration,
    pub idle_timeout: Option<Duration>,
}

impl Default for PostgresSettings {
    fn default() -> Self {
        Self {
            max_connections: NonZeroU32::new(10).expect("the default pool size is positive"),
            acquire_timeout: Duration::from_secs(10),
            idle_timeout: Some(Duration::from_secs(30)),
        }
    }
}

impl PostgresSettings {
    /// Read the application's optional positive PostgreSQL connection limit.
    pub fn from_config(config: &dyn ConfigProvider) -> Result<Self, DatabaseError> {
        let mut settings = Self::default();
        let Some(limit) = config.get("DATABASE_POOL_MAX") else {
            return Ok(settings);
        };
        let value = limit.expose().trim();
        if !value.is_empty() {
            settings.max_connections = value.parse().map_err(|_| {
                DatabaseError::new(
                    ErrorKind::Connection,
                    None,
                    Some(Box::new(std::io::Error::other(
                        "DATABASE_POOL_MAX must be a positive integer",
                    ))),
                )
            })?;
        }
        Ok(settings)
    }
}

impl Postgres {
    /// Register the public connection metadata used in application configuration reports.
    pub fn register_secrets(definitions: &Definitions) {
        let mut url = Definition::required(
            "DATABASE_URL",
            "PostgreSQL connection URL — Postgres connection string; locally, use the Docker Compose default. Provisioned automatically in molecule.dev sandboxes.",
        );
        url.example = Some("postgres://user:pass@localhost:5432/myapp".to_owned());
        url.default = Some(SecretValue::new(
            "postgres://molecule:molecule@127.0.0.1:5432/myapp",
        ));
        definitions.register(url);
    }

    /// SQL constructs supported by the native PostgreSQL connection pool.
    pub fn sql_capabilities() -> SqlCapabilities {
        SqlCapabilities::from([
            (
                SqlFeature::FkReferentialAction,
                SqlCapability::native(
                    "The bond applies the foreign key statement as written and PostgreSQL enforces the referential action.",
                ),
            ),
            (
                SqlFeature::PartialIndex,
                SqlCapability::native(
                    "The bond applies PostgreSQL partial index statements as written.",
                ),
            ),
            (
                SqlFeature::UniquePartialIndex,
                SqlCapability::native(
                    "PostgreSQL enforces unique partial indexes only for rows that match the predicate.",
                ),
            ),
        ])
    }

    /// Open PostgreSQL with verified TLS for remote hosts and redacted statement telemetry.
    pub async fn open(url: &str, reporter: FailureReporter) -> Result<Self, DatabaseError> {
        Self::open_with_settings(url, PostgresSettings::default(), reporter).await
    }

    /// Open PostgreSQL with explicit pool limits and the standard session timeouts.
    pub async fn open_with_settings(
        url: &str,
        settings: PostgresSettings,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let options =
            connection_options(url).map_err(|error| reporter.driver(Operation::Open, error))?;
        Self::connect(options, settings, reporter).await
    }

    fn from_pool(pool: PgPool, reporter: FailureReporter) -> Self {
        Self {
            pool,
            reporter,
            active_transactions: ActiveTransactions::default(),
        }
    }

    /// Open PostgreSQL eagerly from a portable [`DatabaseConfig`].
    pub async fn open_config(
        config: DatabaseConfig,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let pool_cfg = PostgresPoolConfig::from_database_config(&config)?;
        let options = connect_options_from_config(&config)
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        let pool = pool_options(pool_cfg)
            .connect_with(options)
            .await
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Ok(Self::from_pool(pool, reporter))
    }

    /// Build a concrete lazy PostgreSQL pool from a portable [`DatabaseConfig`].
    /// Requires an active Tokio runtime; for synchronous startup outside a runtime use [`Self::from_config`].
    pub fn connect_lazy(
        config: DatabaseConfig,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let pool_cfg = PostgresPoolConfig::from_database_config(&config)?;
        let options = connect_options_from_config(&config)
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        if tokio::runtime::Handle::try_current().is_err() {
            let reason = std::io::Error::other(
                "Postgres::connect_lazy requires an active Tokio runtime; use Postgres::from_config outside a runtime",
            );
            return Err(reporter.driver(
                Operation::Open,
                sqlx::Error::Configuration(Box::new(reason)),
            ));
        }
        let pool = pool_options(pool_cfg).connect_lazy_with(options);
        Ok(Self::from_pool(pool, reporter))
    }

    /// Construct a lazy PostgreSQL pool from a portable [`DatabaseConfig`], matching
    /// `@molecule/api-database-postgresql`'s `createPool(config)`. Works both inside and
    /// outside an active Tokio runtime while validating configuration eagerly.
    pub fn from_config(
        config: DatabaseConfig,
        reporter: FailureReporter,
    ) -> Result<Arc<dyn Database>, DatabaseError> {
        let pool_cfg = PostgresPoolConfig::from_database_config(&config)?;
        let options = connect_options_from_config(&config)
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        if tokio::runtime::Handle::try_current().is_ok() {
            let pool = pool_options(pool_cfg).connect_lazy_with(options);
            return Ok(Arc::new(Self::from_pool(pool, reporter)));
        }
        Ok(Arc::new(DeferredPostgresPool::new(
            options, pool_cfg, reporter,
        )))
    }

    async fn connect(
        options: PgConnectOptions,
        settings: PostgresSettings,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let pool = standard_pool(settings)
            .connect_with(options.disable_statement_logging())
            .await
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Ok(Self::from_pool(pool, reporter))
    }

    /// Open the target database, provisioning it if the server confirms it is missing.
    pub async fn open_for_migrations(
        url: &str,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        Self::open_for_migrations_with_settings(url, PostgresSettings::default(), reporter).await
    }

    /// Provision a missing database and apply explicit connection limits to the application pool.
    pub async fn open_for_migrations_with_settings(
        url: &str,
        settings: PostgresSettings,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let options = connection_options(url)
            .map_err(|error| reporter.driver(Operation::Open, error))?
            .disable_statement_logging();
        let initial = match standard_pool(settings).connect_with(options.clone()).await {
            Ok(pool) => return Ok(Self::from_pool(pool, reporter)),
            Err(error) => error,
        };
        let absent = initial
            .as_database_error()
            .and_then(|error| error.code())
            .as_deref()
            == Some("3D000");
        let Some(database) = options
            .get_database()
            .filter(|name| absent && (1..=63).contains(&name.len()) && !name.contains('\0'))
        else {
            return Err(reporter.driver(Operation::Open, initial));
        };
        let quoted = database.replace('"', "\"\"");
        let mut admin = options
            .clone()
            .database("postgres")
            .connect()
            .await
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        let provision = admin
            .execute(format!("CREATE DATABASE \"{quoted}\"").as_str())
            .await;
        let pool = match (
            provision,
            standard_pool(settings).connect_with(options).await,
        ) {
            (_, Ok(pool)) => pool,
            (Err(error), Err(_)) => return Err(reporter.driver(Operation::Migrate, error)),
            (Ok(_), Err(error)) => return Err(reporter.driver(Operation::Open, error)),
        };
        Ok(Self::from_pool(pool, reporter))
    }

    /// Open one PostgreSQL wire-protocol connection to an isolated local socket.
    #[cfg(unix)]
    pub async fn open_local_socket(
        directory: &Path,
        port: u16,
        acquire_timeout: Duration,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let options = PgConnectOptions::new_without_pgpass()
            .host("localhost")
            .socket(directory)
            .port(port)
            .username("postgres")
            .password("")
            .database("postgres")
            .ssl_mode(PgSslMode::Disable)
            .disable_statement_logging();
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .acquire_timeout(acquire_timeout)
            .connect_with(options)
            .await
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Ok(Self::from_pool(pool, reporter))
    }
}

impl DatabaseProvider for Postgres {
    fn pool(&self) -> Arc<dyn Database> {
        Arc::new(self.clone())
    }

    fn create_pool(&self, config: DatabaseConfig) -> Result<Arc<dyn Database>, DatabaseError> {
        Self::from_config(config, self.reporter.clone())
    }
}

#[derive(Clone, Copy)]
struct PostgresPoolConfig {
    max_connections: u32,
    min_connections: u32,
    acquire_timeout: Duration,
    idle_timeout: Option<Duration>,
}

impl PostgresPoolConfig {
    fn from_settings(settings: PostgresSettings) -> Self {
        Self {
            max_connections: settings.max_connections.get(),
            min_connections: 0,
            acquire_timeout: settings.acquire_timeout,
            idle_timeout: settings.idle_timeout,
        }
    }

    fn from_database_config(config: &DatabaseConfig) -> Result<Self, DatabaseError> {
        let defaults = PostgresSettings::default();
        let max_connections = match config.max {
            Some(0) => {
                return Err(DatabaseError::new(
                    ErrorKind::InvalidParameters,
                    None,
                    Some(Box::new(std::io::Error::other(
                        "database pool max connections must be a positive integer",
                    ))),
                ));
            }
            Some(max) => max,
            None => defaults.max_connections.get(),
        };
        let min_connections = config.min.unwrap_or(0);
        if min_connections > max_connections {
            return Err(DatabaseError::new(
                ErrorKind::InvalidParameters,
                None,
                Some(Box::new(std::io::Error::other(
                    "database pool min connections cannot exceed max connections",
                ))),
            ));
        }
        let acquire_timeout = config
            .connection_timeout_millis
            .map(Duration::from_millis)
            .unwrap_or(defaults.acquire_timeout);
        let idle_timeout = match config.idle_timeout_millis {
            Some(0) => None,
            Some(ms) => Some(Duration::from_millis(ms)),
            None => defaults.idle_timeout,
        };
        Ok(Self {
            max_connections,
            min_connections,
            acquire_timeout,
            idle_timeout,
        })
    }
}

struct DeferredPostgresPool {
    options: PgConnectOptions,
    config: PostgresPoolConfig,
    reporter: FailureReporter,
    pool: Mutex<Option<Arc<Postgres>>>,
}

impl DeferredPostgresPool {
    fn new(
        options: PgConnectOptions,
        config: PostgresPoolConfig,
        reporter: FailureReporter,
    ) -> Self {
        Self {
            options,
            config,
            reporter,
            pool: Mutex::new(None),
        }
    }

    async fn get_or_init(&self) -> Arc<Postgres> {
        let mut guard = self.pool.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Arc::clone(existing);
        }
        let pool = pool_options(self.config).connect_lazy_with(self.options.clone());
        let database = Arc::new(Postgres::from_pool(pool, self.reporter.clone()));
        *guard = Some(Arc::clone(&database));
        database
    }
}

impl Database for DeferredPostgresPool {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Postgres
    }

    fn query<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(async move { self.get_or_init().await.query(text, parameters).await })
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        Box::pin(async move { self.get_or_init().await.connect().await })
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        Box::pin(async move { self.get_or_init().await.begin().await })
    }

    fn begin_schema<'a>(&'a self, resource: &'a str) -> DatabaseFuture<'a, Box<dyn Transaction>> {
        Box::pin(async move { self.get_or_init().await.begin_schema(resource).await })
    }

    fn schema_query<'a>(
        &'a self,
        resource: &'a str,
        text: &'a str,
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(async move { self.get_or_init().await.schema_query(resource, text).await })
    }

    fn stats(&self) -> Option<PoolStats> {
        match self.pool.try_lock() {
            Ok(guard) => match guard.as_ref() {
                Some(pool) => pool.stats(),
                None => Some(PoolStats::default()),
            },
            Err(_) => Some(PoolStats::default()),
        }
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            let mut guard = self.pool.lock().await;
            if let Some(database) = guard.take() {
                database.pool.close().await;
            }
        })
    }
}

fn standard_pool(settings: PostgresSettings) -> PgPoolOptions {
    pool_options(PostgresPoolConfig::from_settings(settings))
}

fn pool_options(config: PostgresPoolConfig) -> PgPoolOptions {
    PgPoolOptions::new()
        .max_connections(config.max_connections)
        .min_connections(config.min_connections)
        .acquire_timeout(config.acquire_timeout)
        .idle_timeout(config.idle_timeout)
        .after_connect(|connection, _metadata| {
            Box::pin(async move {
                connection
                    .execute(
                        "SET statement_timeout = '30s'; SET idle_in_transaction_session_timeout = '60s';",
                    )
                    .await?;
                Ok(())
            })
        })
}

/// Return whether a PostgreSQL connection URL targets a local host, Unix socket, or explicitly disables SSL.
pub fn is_local_url(input: &str) -> bool {
    let Ok(url) = url::Url::parse(input) else {
        return false;
    };
    if url
        .query_pairs()
        .any(|(key, value)| key == "sslmode" && value == "disable")
    {
        return true;
    }
    if url
        .query_pairs()
        .any(|(key, value)| key == "host" && value.starts_with('/'))
    {
        return true;
    }
    let Some(host) = url.host_str() else {
        return true;
    };
    let host = host.trim_matches(['[', ']']);
    host.eq_ignore_ascii_case("localhost")
        || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Derive the PostgreSQL TLS configuration from a database URL and process environment,
/// matching `@molecule/api-database-postgresql`'s verify-by-default `deriveSsl` helper.
pub fn derive_ssl(database_url: &str) -> DatabaseSsl {
    let root = std::env::var("PGSSLROOTCERT").ok();
    let reject_unauthorized = std::env::var("DATABASE_SSL_REJECT_UNAUTHORIZED").ok();
    derive_ssl_with_env(
        database_url,
        root.as_deref(),
        reject_unauthorized.as_deref(),
    )
}

/// Pure variant of [`derive_ssl`] that accepts explicit `PGSSLROOTCERT` and
/// `DATABASE_SSL_REJECT_UNAUTHORIZED` values.
pub fn derive_ssl_with_env(
    database_url: &str,
    root_cert_path: Option<&str>,
    reject_unauthorized: Option<&str>,
) -> DatabaseSsl {
    if is_local_url(database_url) {
        return DatabaseSsl::Enabled(false);
    }
    if let Some(path) = root_cert_path.filter(|path| !path.is_empty())
        && let Ok(ca) = std::fs::read_to_string(path)
    {
        return DatabaseSsl::Config {
            reject_unauthorized: Some(true),
            ca: Some(ca),
            key: None,
            cert: None,
        };
    }
    let url_no_verify = url::Url::parse(database_url).is_ok_and(|url| {
        url.query_pairs()
            .any(|(key, value)| key == "sslmode" && value == "no-verify")
    });
    if reject_unauthorized == Some("false") || url_no_verify {
        return DatabaseSsl::Config {
            reject_unauthorized: Some(false),
            ca: None,
            key: None,
            cert: None,
        };
    }
    DatabaseSsl::Enabled(true)
}

fn connect_options_from_config(config: &DatabaseConfig) -> Result<PgConnectOptions, sqlx::Error> {
    let root = std::env::var("PGSSLROOTCERT").ok();
    let reject_unauthorized = std::env::var("DATABASE_SSL_REJECT_UNAUTHORIZED").ok();
    connect_options_from_config_with_env(config, root.as_deref(), reject_unauthorized.as_deref())
}

fn connect_options_from_config_with_env(
    config: &DatabaseConfig,
    app_root: Option<&str>,
    reject_unauthorized: Option<&str>,
) -> Result<PgConnectOptions, sqlx::Error> {
    let connection_string = config
        .connection_string
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let mut url_has_explicit_sslmode = false;
    let mut options = if let Some(url_str) = connection_string {
        if config.ssl.is_none() {
            url_has_explicit_sslmode = url::Url::parse(url_str).is_ok_and(|parsed| {
                parsed.query_pairs().any(|(key, value)| {
                    key == "sslmode" && !matches!(value.as_ref(), "allow" | "prefer")
                })
            });
            connection_options_with_tls(url_str, app_root, reject_unauthorized)?
        } else {
            let mut parsed = url::Url::parse(url_str)
                .map_err(|error| sqlx::Error::Configuration(Box::new(error)))?;
            let is_no_verify = parsed
                .query_pairs()
                .any(|(key, value)| key == "sslmode" && value == "no-verify");
            if is_no_verify {
                let params = parsed
                    .query_pairs()
                    .into_owned()
                    .filter(|(key, _)| key != "sslmode")
                    .collect::<Vec<_>>();
                parsed
                    .query_pairs_mut()
                    .clear()
                    .extend_pairs(params)
                    .append_pair("sslmode", "require");
            }
            PgConnectOptions::from_str(parsed.as_str())?.statement_cache_capacity(1)
        }
    } else {
        PgConnectOptions::new_without_pgpass().statement_cache_capacity(1)
    };

    let host_overridden = config
        .host
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    if let Some(host) = config
        .host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if host.starts_with('/') {
            options = options.socket(host);
        } else {
            options = options.host(host);
        }
    }
    if let Some(port) = config.port {
        options = options.port(port);
    }
    if let Some(database) = config.database.as_deref().filter(|s| !s.is_empty()) {
        options = options.database(database);
    }
    if let Some(user) = config.user.as_deref().filter(|s| !s.is_empty()) {
        options = options.username(user);
    }
    if let Some(password) = config.password.as_deref() {
        options = options.password(password);
    }

    if let Some(ssl) = &config.ssl {
        options = apply_postgres_ssl(options, ssl);
    } else if connection_string.is_none() || (host_overridden && !url_has_explicit_sslmode) {
        let host = options.get_host().trim_matches(['[', ']']);
        let local = options.get_socket().is_some()
            || host.eq_ignore_ascii_case("localhost")
            || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
        let mut has_root_cert = false;
        if let Some(root) = app_root.filter(|path| !path.is_empty())
            && std::fs::metadata(root).is_ok_and(|meta| meta.is_file())
        {
            options = options.ssl_root_cert(root);
            has_root_cert = true;
        }
        let mode = if local {
            PgSslMode::Disable
        } else if !has_root_cert && reject_unauthorized == Some("false") {
            PgSslMode::Require
        } else {
            PgSslMode::VerifyFull
        };
        options = options.ssl_mode(mode);
    }

    Ok(options.disable_statement_logging())
}

fn apply_postgres_ssl(mut options: PgConnectOptions, ssl: &DatabaseSsl) -> PgConnectOptions {
    match ssl {
        DatabaseSsl::Enabled(false) => options.ssl_mode(PgSslMode::Disable),
        DatabaseSsl::Enabled(true) => options.ssl_mode(PgSslMode::VerifyFull),
        DatabaseSsl::Config {
            reject_unauthorized,
            ca,
            key,
            cert,
        } => {
            let mode = if *reject_unauthorized == Some(false) {
                PgSslMode::Require
            } else {
                PgSslMode::VerifyFull
            };
            options = options.ssl_mode(mode);
            if let Some(ca) = ca.as_deref().filter(|s| !s.is_empty()) {
                if ca.contains("-----BEGIN ") {
                    options = options.ssl_root_cert_from_pem(ca.as_bytes().to_vec());
                } else {
                    options = options.ssl_root_cert(ca);
                }
            }
            if let Some(cert) = cert.as_deref().filter(|s| !s.is_empty()) {
                if cert.contains("-----BEGIN ") {
                    options = options.ssl_client_cert_from_pem(cert.as_bytes());
                } else {
                    options = options.ssl_client_cert(cert);
                }
            }
            if let Some(key) = key.as_deref().filter(|s| !s.is_empty()) {
                if key.contains("-----BEGIN ") {
                    options = options.ssl_client_key_from_pem(key.as_bytes());
                } else {
                    options = options.ssl_client_key(key);
                }
            }
            options
        }
    }
}

fn connection_options(input: &str) -> Result<PgConnectOptions, sqlx::Error> {
    let root = std::env::var("PGSSLROOTCERT").ok();
    let reject_unauthorized = std::env::var("DATABASE_SSL_REJECT_UNAUTHORIZED").ok();
    connection_options_with_tls(input, root.as_deref(), reject_unauthorized.as_deref())
}

fn connection_options_with_tls(
    input: &str,
    app_root: Option<&str>,
    reject_unauthorized: Option<&str>,
) -> Result<PgConnectOptions, sqlx::Error> {
    let mut url =
        url::Url::parse(input).map_err(|error| sqlx::Error::Configuration(Box::new(error)))?;
    let tls = url
        .query_pairs()
        .find_map(|(key, value)| (key == "sslmode").then(|| value.into_owned()));
    if tls.as_deref() == Some("no-verify") {
        let params = url
            .query_pairs()
            .into_owned()
            .filter(|(key, _)| key != "sslmode")
            .collect::<Vec<_>>();
        url.query_pairs_mut()
            .clear()
            .extend_pairs(params)
            .append_pair("sslmode", "require");
    }
    let mut options = PgConnectOptions::from_str(url.as_str())?;
    let mut has_root_cert = url
        .query_pairs()
        .any(|(key, _)| key == "sslrootcert" || key == "ssl-root-cert");
    if !has_root_cert
        && let Some(root) = app_root.filter(|path| !path.is_empty())
        && std::fs::metadata(root).is_ok_and(|meta| meta.is_file())
    {
        options = options.ssl_root_cert(root);
        has_root_cert = true;
    }
    let host = options.get_host().trim_matches(['[', ']']);
    let local = options.get_socket().is_some()
        || host.eq_ignore_ascii_case("localhost")
        || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
    let mode = match tls.as_deref() {
        Some("disable") => PgSslMode::Disable,
        Some("no-verify") => PgSslMode::Require,
        Some("verify-ca") => PgSslMode::VerifyCa,
        Some("verify-full" | "require") => PgSslMode::VerifyFull,
        None | Some("allow" | "prefer") if local => PgSslMode::Disable,
        None | Some("allow" | "prefer")
            if !has_root_cert && reject_unauthorized == Some("false") =>
        {
            PgSslMode::Require
        }
        _ => PgSslMode::VerifyFull,
    };
    // Normal execution uses unnamed statements. Empty results briefly cache a
    // named statement so the protocol can describe it and explicitly close it.
    Ok(options.ssl_mode(mode).statement_cache_capacity(1))
}

implement_pool!(
    Postgres,
    sqlx::Postgres,
    Postgres,
    check_commit,
    lock_schema,
    opens_manual_transaction
);
crate::migrations::implement_migrator!(
    Postgres,
    "BEGIN",
    crate::migrations::POSTGRES_LEDGER,
    Postgres,
    "CURRENT_TIMESTAMP",
    crate::migrations::apply_postgres
);

fn opens_manual_transaction(text: &str) -> bool {
    use crate::migrations::{Dialect, mask};

    if !text.as_bytes().windows(5).any(|window| {
        window.eq_ignore_ascii_case(b"BEGIN") || window.eq_ignore_ascii_case(b"START")
    }) {
        return false;
    }
    let statement = mask(text, Dialect::Postgres);
    let Some(first) = statement
        .split(';')
        .find(|statement| !statement.trim().is_empty())
    else {
        return false;
    };
    let mut words = first.split_whitespace();
    words.next().is_some_and(|command| {
        command.eq_ignore_ascii_case("BEGIN")
            || (command.eq_ignore_ascii_case("START")
                && words
                    .next()
                    .is_some_and(|word| word.eq_ignore_ascii_case("TRANSACTION")))
    })
}

async fn check_commit(
    mut transaction: sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<sqlx::Transaction<'_, sqlx::Postgres>, sqlx::Error> {
    // PostgreSQL answers COMMIT with ROLLBACK when the transaction is aborted.
    // Check the server first because SQLx does not expose the command tag.
    transaction.execute("SELECT 1").await?;
    Ok(transaction)
}

async fn lock_schema(
    transaction: &mut dyn Transaction,
    resource: &str,
) -> Result<(), DatabaseError> {
    transaction
        .query(
            "SELECT pg_advisory_xact_lock(hashtextextended('molecule-schema:' || current_schema() || ':' || $1, 0)) IS NULL AS locked",
            &[Parameter::Text(resource)],
        )
        .await?;
    Ok(())
}

async fn query_on<'a>(
    executor: &'a mut sqlx::PgConnection,
    reporter: &'a FailureReporter,
    text: &'a str,
    parameters: &'a [Parameter<'a>],
) -> Result<QueryResult, DatabaseError> {
    query_with_limit(executor, reporter, text, parameters, usize::MAX)
        .await
        .map(|output| output.result)
}

async fn query_with_limit<'a>(
    executor: &'a mut sqlx::PgConnection,
    reporter: &'a FailureReporter,
    text: &'a str,
    parameters: &'a [Parameter<'a>],
    max_rows: usize,
) -> Result<InspectionResult, DatabaseError> {
    if executor.cached_statements_size() != 0 {
        executor
            .clear_cached_statements()
            .await
            .map_err(|error| reporter.driver(Operation::Query, error))?;
    }
    let mut query = sqlx::query(text).persistent(false);
    for &parameter in parameters {
        query = match parameter {
            Parameter::Null(ParameterType::Boolean) => query.bind(None::<bool>),
            Parameter::Null(ParameterType::Integer) => query.bind(None::<i64>),
            Parameter::Null(ParameterType::Float) => query.bind(None::<f64>),
            Parameter::Null(ParameterType::Text) => query.bind(None::<&str>),
            Parameter::Null(ParameterType::Bytes) => query.bind(None::<&[u8]>),
            Parameter::Null(ParameterType::Uuid) => query.bind(None::<Uuid>),
            Parameter::Null(ParameterType::Date) => query.bind(None::<NaiveDate>),
            Parameter::Null(ParameterType::Timestamp) => query.bind(None::<DateTime<Utc>>),
            Parameter::Null(ParameterType::Json) => {
                query.bind(None::<sqlx::types::Json<serde_json::Value>>)
            }
            Parameter::Boolean(value) => query.bind(value),
            Parameter::Integer(value) => query.bind(value),
            Parameter::Float(value) => query.bind(value),
            Parameter::Text(value) => query.bind(value),
            Parameter::Bytes(value) => query.bind(value),
            Parameter::Uuid(value) => query.bind(value),
            Parameter::Date(value) => query.bind(value),
            Parameter::Timestamp(value) => query.bind(value),
            Parameter::Json(value) => query.bind(sqlx::types::Json(value)),
        };
    }
    let mut rows = executor.fetch_many(query);
    let mut output = QueryResult::default();
    let mut truncated = false;
    while let Some(item) = rows
        .try_next()
        .await
        .map_err(|error| reporter.driver(Operation::Query, error))?
    {
        match item {
            Either::Left(result) => output.row_count = Some(result.rows_affected()),
            Either::Right(row) => {
                if output.fields.is_empty() {
                    output.fields = fields(row.columns());
                }
                if output.rows.len() < max_rows {
                    output.rows.push(
                        parse_row(&row)
                            .map_err(|error| reporter.driver(Operation::Query, error))?,
                    );
                } else {
                    truncated = true;
                }
            }
        }
    }
    drop(rows);
    if output.rows.is_empty() && !truncated {
        let types: Vec<_> = parameters.iter().map(parameter_type).collect();
        let statement = executor
            .prepare_with(text, &types)
            .await
            .map_err(|error| reporter.driver(Operation::Query, error))?;
        output.fields = fields(statement.columns());
        executor
            .clear_cached_statements()
            .await
            .map_err(|error| reporter.driver(Operation::Query, error))?;
    }
    Ok(InspectionResult {
        result: output,
        truncated,
    })
}

fn fields(columns: &[PgColumn]) -> Vec<Field> {
    columns
        .iter()
        .map(|column| Field {
            name: column.name().to_owned(),
            data_type_id: column.type_info().oid().map(|oid| oid.0),
        })
        .collect()
}

fn parameter_type(parameter: &Parameter<'_>) -> PgTypeInfo {
    match parameter {
        Parameter::Boolean(_) | Parameter::Null(ParameterType::Boolean) => pg_type::<bool>(),
        Parameter::Integer(_) | Parameter::Null(ParameterType::Integer) => pg_type::<i64>(),
        Parameter::Float(_) | Parameter::Null(ParameterType::Float) => pg_type::<f64>(),
        Parameter::Text(_) | Parameter::Null(ParameterType::Text) => pg_type::<&str>(),
        Parameter::Bytes(_) | Parameter::Null(ParameterType::Bytes) => pg_type::<&[u8]>(),
        Parameter::Uuid(_) | Parameter::Null(ParameterType::Uuid) => pg_type::<Uuid>(),
        Parameter::Date(_) | Parameter::Null(ParameterType::Date) => pg_type::<NaiveDate>(),
        Parameter::Timestamp(_) | Parameter::Null(ParameterType::Timestamp) => {
            pg_type::<DateTime<Utc>>()
        }
        Parameter::Json(_) | Parameter::Null(ParameterType::Json) => {
            pg_type::<sqlx::types::Json<serde_json::Value>>()
        }
    }
}

fn pg_type<T: Type<sqlx::Postgres>>() -> PgTypeInfo {
    T::type_info()
}

fn parse_row(row: &PgRow) -> Result<Row, sqlx::Error> {
    row.columns()
        .iter()
        .enumerate()
        .map(|(index, column)| {
            let raw = row.try_get_raw(index)?;
            let kind = column.type_info().kind();
            let cell = if raw.is_null() {
                Cell::Null
            } else if matches!(kind, PgTypeKind::Enum(_)) {
                // PostgreSQL's binary representation of an enum is its UTF-8 label.
                Cell::Text(row.try_get_unchecked(index)?)
            } else if let PgTypeKind::Array(element) = kind
                && matches!(element.kind(), PgTypeKind::Enum(_))
            {
                let oid = element.oid().ok_or_else(|| invalid_display_value(index))?.0;
                parse_opaque_array(raw, index, oid, parse_text_value)?
            } else if let Some(display) = ranges::Display::for_type(column.type_info()) {
                display.decode(raw, index)?
            } else if let Some(display) = identifiers::Display::for_type(column.type_info()) {
                display.decode(raw, index)?
            } else if let Some(display) = geometry::Display::for_type(column.type_info()) {
                display.decode(raw, index)?
            } else {
                match column.type_info().name() {
                    "BOOL" => Cell::Boolean(row.try_get(index)?),
                    "INT2" => Cell::Integer(i64::from(row.try_get::<i16, _>(index)?)),
                    "INT4" => Cell::Integer(i64::from(row.try_get::<i32, _>(index)?)),
                    "INT8" => Cell::Integer(row.try_get(index)?),
                    "OID" => Cell::Integer(i64::from(row.try_get::<Oid, _>(index)?.0)),
                    "POINT" => Cell::Json(geometry::point_json(row.try_get::<PgPoint, _>(index)?)),
                    "CIRCLE" => {
                        Cell::Json(geometry::circle_json(row.try_get::<PgCircle, _>(index)?))
                    }
                    "FLOAT4" => Cell::Float(f64::from(row.try_get::<f32, _>(index)?)),
                    "FLOAT8" => Cell::Float(row.try_get(index)?),
                    "BYTEA" => Cell::Bytes(row.try_get(index)?),
                    "BIT" | "VARBIT" => Cell::Text(parse_bit_value(raw, index)?),
                    "BIT[]" => parse_opaque_array(raw, index, 1560, decode_bit_value)?,
                    "VARBIT[]" => parse_opaque_array(raw, index, 1562, decode_bit_value)?,
                    "UUID" => Cell::Text(row.try_get::<Uuid, _>(index)?.to_string()),
                    "INET" => Cell::Text(parse_network(raw, index, false)?),
                    "CIDR" => Cell::Text(parse_network(raw, index, true)?),
                    "MACADDR" => Cell::Text(parse_mac_address(raw, index, 6)?),
                    "MACADDR8" => Cell::Text(parse_mac_address(raw, index, 8)?),
                    "INET[]" => network_array::decode(raw, index, network_array::Kind::Inet)?,
                    "CIDR[]" => network_array::decode(raw, index, network_array::Kind::Cidr)?,
                    "MACADDR[]" => network_array::decode(raw, index, network_array::Kind::Mac)?,
                    "MACADDR8[]" => network_array::decode(raw, index, network_array::Kind::Mac8)?,
                    "TIMESTAMPTZ" => Cell::Text(
                        row.try_get::<DateTime<Utc>, _>(index)?
                            .to_rfc3339_opts(SecondsFormat::Millis, true),
                    ),
                    "TIMESTAMP" => Cell::Text(row.try_get::<NaiveDateTime, _>(index)?.to_string()),
                    "DATE" => Cell::Text(row.try_get::<NaiveDate, _>(index)?.to_string()),
                    "TIME" if column.type_info().oid().is_some_and(|oid| oid.0 == 1083) => {
                        Cell::Text(parse_time(row, index, raw.format())?)
                    }
                    "TIMETZ" if column.type_info().oid().is_some_and(|oid| oid.0 == 1266) => {
                        Cell::Text(parse_time_with_offset(raw, index)?)
                    }
                    "INTERVAL" => Cell::Json(interval_parts(row.try_get(index)?)),
                    "INTERVAL[]" => parse_interval_array(raw, index)?,
                    "NUMERIC" => Cell::Text(numeric::decode(raw, index)?),
                    "JSON" | "JSONB" => Cell::Json(
                        row.try_get::<sqlx::types::Json<serde_json::Value>, _>(index)?
                            .0,
                    ),
                    "BOOL[]" => parse_array::<bool>(row, index, Value::from)?,
                    "INT2[]" => parse_array::<i16>(row, index, Value::from)?,
                    "INT4[]" => parse_array::<i32>(row, index, Value::from)?,
                    "INT8[]" => {
                        parse_array::<i64>(row, index, |item| Value::String(item.to_string()))?
                    }
                    "OID[]" => parse_array::<Oid>(row, index, |item| Value::from(item.0))?,
                    "POINT[]" => parse_array::<PgPoint>(row, index, geometry::point_json)?,
                    "FLOAT4[]" => parse_array::<f32>(row, index, |item| {
                        // The pg text protocol exposes the shortest float4 decimal.
                        item.to_string()
                            .parse::<f64>()
                            .ok()
                            .map_or(Value::Null, Value::from)
                    })?,
                    "FLOAT8[]" => parse_array::<f64>(row, index, Value::from)?,
                    "TEXT[]" | "VARCHAR[]" | "CHAR[]" => {
                        parse_array::<String>(row, index, Value::String)?
                    }
                    "NAME[]" => parse_opaque_array(raw, index, 19, parse_text_value)?,
                    "BYTEA[]" => parse_array::<Vec<u8>>(row, index, |bytes| buffer_value(&bytes))?,
                    "UUID[]" => {
                        parse_array::<Uuid>(row, index, |item| Value::String(item.to_string()))?
                    }
                    "DATE[]" => parse_array::<NaiveDate>(row, index, |date| {
                        Value::String(
                            date.and_time(NaiveTime::MIN)
                                .and_utc()
                                .to_rfc3339_opts(SecondsFormat::Millis, true),
                        )
                    })?,
                    "TIMESTAMP[]" => parse_array::<NaiveDateTime>(row, index, |stamp| {
                        Value::String(stamp.and_utc().to_rfc3339_opts(SecondsFormat::Millis, true))
                    })?,
                    "TIMESTAMPTZ[]" => parse_array::<DateTime<Utc>>(row, index, |stamp| {
                        Value::String(stamp.to_rfc3339_opts(SecondsFormat::Millis, true))
                    })?,
                    "NUMERIC[]" => parse_array::<sqlx::types::BigDecimal>(row, index, |item| {
                        item.to_string()
                            .parse::<f64>()
                            .ok()
                            .map_or(Value::Null, Value::from)
                    })?,
                    "JSON[]" | "JSONB[]" => {
                        parse_array::<sqlx::types::Json<Value>>(row, index, |item| item.0)?
                    }
                    "VOID" => Cell::Text(String::new()),
                    _ if column.type_info().oid().is_some_and(|oid| oid.0 == 2278) => {
                        Cell::Text(String::new())
                    }
                    _ => Cell::Text(row.try_get(index)?),
                }
            };
            Ok((column.name().to_owned(), cell))
        })
        .collect()
}

fn interval_parts(interval: PgInterval) -> Value {
    let seconds = interval.microseconds / 1_000_000;
    let mut parts: Map<String, Value> = [
        ("years", i64::from(interval.months / 12)),
        ("months", i64::from(interval.months % 12)),
        ("days", i64::from(interval.days)),
        ("hours", seconds / 3600),
        ("minutes", seconds / 60 % 60),
        ("seconds", seconds % 60),
    ]
    .into_iter()
    .filter(|(_, value)| *value != 0)
    .map(|(key, value)| (key.to_owned(), Value::from(value)))
    .collect();
    let fraction = interval.microseconds % 1_000_000;
    if fraction != 0 {
        let milliseconds = if fraction % 1000 == 0 {
            Value::from(fraction / 1000)
        } else {
            Value::from(fraction as f64 / 1000.0)
        };
        parts.insert("milliseconds".to_owned(), milliseconds);
    }
    Value::Object(parts)
}

fn parse_interval_array(raw: PgValueRef<'_>, index: usize) -> Result<Cell, sqlx::Error> {
    let array = raw.as_bytes().ok().and_then(|bytes| {
        binary_array::decode(bytes, 1186, |element| {
            let (microseconds, remaining) = element.split_first_chunk::<8>()?;
            let (days, months) = remaining.split_first_chunk::<4>()?;
            Some(interval_parts(PgInterval {
                microseconds: i64::from_be_bytes(*microseconds),
                days: i32::from_be_bytes(*days),
                months: i32::from_be_bytes(months.try_into().ok()?),
            }))
        })
    });
    array
        .map(|array| Cell::Json(array.elements))
        .ok_or_else(|| sqlx::Error::ColumnDecode {
            index: index.to_string(),
            source: "invalid PostgreSQL interval array".into(),
        })
}

fn parse_time(row: &PgRow, index: usize, format: PgValueFormat) -> Result<String, sqlx::Error> {
    if matches!(format, PgValueFormat::Text) {
        return row.try_get_unchecked(index);
    }
    format_clock(row.try_get_unchecked(index)?, index)
}

fn parse_network(raw: PgValueRef<'_>, index: usize, cidr: bool) -> Result<String, sqlx::Error> {
    if matches!(raw.format(), PgValueFormat::Text) {
        return raw
            .as_str()
            .map(str::to_owned)
            .map_err(|_| invalid_network(index));
    }
    let bytes = raw.as_bytes().map_err(|_| invalid_network(index))?;
    parse_network_binary(bytes, cidr).ok_or_else(|| invalid_network(index))
}

fn parse_network_binary(bytes: &[u8], cidr: bool) -> Option<String> {
    let (header, octets) = bytes.split_first_chunk::<4>()?;
    let (address, mask_bits) = match (header[0], header[3]) {
        (2, 4) => {
            let octets: [u8; 4] = octets.try_into().ok()?;
            (IpAddr::from(octets), 32)
        }
        (3, 16) => {
            let octets: [u8; 16] = octets.try_into().ok()?;
            (IpAddr::from(octets), 128)
        }
        _ => return None,
    };
    let prefix = header[1];
    if prefix > mask_bits {
        return None;
    }
    let rendered = match address {
        IpAddr::V6(ipv6) if ipv6.segments()[..6] == [0; 6] && ipv6.segments()[6] != 0 => {
            // PostgreSQL's text output uses a dotted IPv4 tail for compatible addresses.
            let octets = ipv6.octets();
            let tail = Ipv4Addr::new(octets[12], octets[13], octets[14], octets[15]);
            format!("::{tail}")
        }
        _ => address.to_string(),
    };
    Some(if cidr || prefix < mask_bits {
        format!("{rendered}/{prefix}")
    } else {
        rendered
    })
}

fn parse_mac_address(
    raw: PgValueRef<'_>,
    index: usize,
    length: usize,
) -> Result<String, sqlx::Error> {
    if matches!(raw.format(), PgValueFormat::Text) {
        return raw
            .as_str()
            .map(str::to_owned)
            .map_err(|_| invalid_network(index));
    }
    let octets = raw.as_bytes().map_err(|_| invalid_network(index))?;
    parse_mac_binary(octets, length).ok_or_else(|| invalid_network(index))
}

fn parse_mac_binary(octets: &[u8], length: usize) -> Option<String> {
    if octets.len() != length {
        return None;
    }
    let mut address = String::with_capacity(length * 3 - 1);
    for (position, byte) in octets.iter().enumerate() {
        if position != 0 {
            address.push(':');
        }
        write!(address, "{byte:02x}").expect("writing a MAC address to a string cannot fail");
    }
    Some(address)
}

fn invalid_network(index: usize) -> sqlx::Error {
    sqlx::Error::ColumnDecode {
        index: index.to_string(),
        source: std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "invalid PostgreSQL network address",
        )
        .into(),
    }
}

fn parse_time_with_offset(raw: PgValueRef<'_>, index: usize) -> Result<String, sqlx::Error> {
    if matches!(raw.format(), PgValueFormat::Text) {
        return raw
            .as_str()
            .map(str::to_owned)
            .map_err(|_| invalid_clock(index));
    }
    let bytes = raw.as_bytes().map_err(|_| invalid_clock(index))?;
    let (micros, offset) = bytes
        .split_first_chunk::<8>()
        .ok_or_else(|| invalid_clock(index))?;
    let offset: [u8; 4] = offset.try_into().map_err(|_| invalid_clock(index))?;
    let west = i32::from_be_bytes(offset);
    let seconds = west.unsigned_abs();
    if seconds >= 16 * 3600 {
        return Err(invalid_clock(index));
    }
    let mut clock = format_clock(i64::from_be_bytes(*micros), index)?;
    let sign = if west > 0 { '-' } else { '+' };
    let hours = seconds / 3600;
    let minutes = seconds / 60 % 60;
    let remainder = seconds % 60;
    clock.push_str(&format!("{sign}{hours:02}"));
    if minutes != 0 || remainder != 0 {
        clock.push_str(&format!(":{minutes:02}"));
    }
    if remainder != 0 {
        clock.push_str(&format!(":{remainder:02}"));
    }
    Ok(clock)
}

fn format_clock(micros: i64, index: usize) -> Result<String, sqlx::Error> {
    const MICROS_PER_SECOND: i64 = 1_000_000;
    if !(0..=86_400 * MICROS_PER_SECOND).contains(&micros) {
        return Err(invalid_clock(index));
    }
    let seconds = micros / MICROS_PER_SECOND;
    let mut clock = format!(
        "{:02}:{:02}:{:02}",
        seconds / 3600,
        seconds / 60 % 60,
        seconds % 60
    );
    let fraction = micros % MICROS_PER_SECOND;
    if fraction != 0 {
        let fraction = format!("{fraction:06}");
        clock.push('.');
        clock.push_str(fraction.trim_end_matches('0'));
    }
    Ok(clock)
}

fn invalid_clock(index: usize) -> sqlx::Error {
    sqlx::Error::ColumnDecode {
        index: index.to_string(),
        source: std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid PostgreSQL time")
            .into(),
    }
}

// The published driver exposes unsupported array element types as PostgreSQL text.
fn parse_opaque_array(
    raw: PgValueRef<'_>,
    index: usize,
    element_oid: u32,
    element: impl Fn(&[u8]) -> Option<String>,
) -> Result<Cell, sqlx::Error> {
    parse_opaque_array_delimited(raw, index, element_oid, element, ',')
}

fn parse_opaque_array_delimited(
    raw: PgValueRef<'_>,
    index: usize,
    element_oid: u32,
    element: impl Fn(&[u8]) -> Option<String>,
    delimiter: char,
) -> Result<Cell, sqlx::Error> {
    if matches!(raw.format(), PgValueFormat::Text) {
        return raw
            .as_str()
            .map(|value| Cell::Text(value.to_owned()))
            .map_err(|_| invalid_display_value(index));
    }
    raw.as_bytes()
        .ok()
        .and_then(|bytes| {
            binary_array::decode(bytes, element_oid, |part| element(part).map(Value::String))
        })
        .and_then(|array| array.to_postgres_text_delimited(delimiter))
        .map(Cell::Text)
        .ok_or_else(|| invalid_display_value(index))
}

fn parse_text_value(bytes: &[u8]) -> Option<String> {
    std::str::from_utf8(bytes).ok().map(str::to_owned)
}

fn parse_bit_value(raw: PgValueRef<'_>, index: usize) -> Result<String, sqlx::Error> {
    if matches!(raw.format(), PgValueFormat::Text) {
        return raw
            .as_str()
            .map(str::to_owned)
            .map_err(|_| invalid_display_value(index));
    }
    raw.as_bytes()
        .ok()
        .and_then(decode_bit_value)
        .ok_or_else(|| invalid_display_value(index))
}

fn decode_bit_value(bytes: &[u8]) -> Option<String> {
    let (length, octets) = bytes.split_first_chunk::<4>()?;
    let length = usize::try_from(i32::from_be_bytes(*length)).ok()?;
    if length.div_ceil(8) != octets.len() {
        return None;
    }
    let mut bits = String::with_capacity(length);
    for index in 0..length {
        bits.push(if octets[index / 8] & (0x80 >> (index % 8)) == 0 {
            '0'
        } else {
            '1'
        });
    }
    Some(bits)
}

fn buffer_value(bytes: &[u8]) -> Value {
    serde_json::json!({"type": "Buffer", "data": bytes})
}

fn invalid_display_value(index: usize) -> sqlx::Error {
    sqlx::Error::ColumnDecode {
        index: index.to_string(),
        source: "invalid PostgreSQL display value".into(),
    }
}

fn parse_array<T>(
    row: &PgRow,
    index: usize,
    element: impl Fn(T) -> Value,
) -> Result<Cell, sqlx::Error>
where
    Vec<Option<T>>: for<'value> sqlx::Decode<'value, sqlx::Postgres> + Type<sqlx::Postgres>,
{
    let raw = row.try_get_raw(index)?;
    if let PgTypeKind::Array(element_type) = row.columns()[index].type_info().kind()
        && matches!(raw.format(), PgValueFormat::Binary)
        && let Some(oid) = element_type.oid().map(|oid| oid.0)
        && let Some(decode) = array_element_decoder(oid)
    {
        // The SQLx Vec decoder accepts a single dimension. PostgreSQL arrays can
        // contain nested dimensions and non-default lower bounds.
        return raw
            .as_bytes()
            .ok()
            .and_then(|bytes| binary_array::decode(bytes, oid, decode))
            .map(|array| Cell::Json(array.elements))
            .ok_or_else(|| sqlx::Error::ColumnDecode {
                index: index.to_string(),
                source: "invalid PostgreSQL value array".into(),
            });
    }
    row.try_get::<Vec<Option<T>>, _>(index).map(|array| {
        Cell::Json(Value::Array(
            array
                .into_iter()
                .map(|item| item.map_or(Value::Null, &element))
                .collect(),
        ))
    })
}

type ArrayElementDecoder = fn(&[u8]) -> Option<Value>;

fn array_element_decoder(oid: u32) -> Option<ArrayElementDecoder> {
    Some(match oid {
        16 => |bytes| match bytes {
            [0] => Some(Value::Bool(false)),
            [1] => Some(Value::Bool(true)),
            _ => None,
        },
        17 => |bytes| Some(buffer_value(bytes)),
        20 => |bytes| {
            Some(Value::String(
                i64::from_be_bytes(bytes.try_into().ok()?).to_string(),
            ))
        },
        21 => |bytes| Some(Value::from(i16::from_be_bytes(bytes.try_into().ok()?))),
        23 => |bytes| Some(Value::from(i32::from_be_bytes(bytes.try_into().ok()?))),
        25 | 1042 | 1043 => |bytes| Some(Value::from(std::str::from_utf8(bytes).ok()?)),
        26 => |bytes| Some(Value::from(u32::from_be_bytes(bytes.try_into().ok()?))),
        114 => |bytes| serde_json::from_slice(bytes).ok(),
        600 => geometry::decode_point_json,
        700 => |bytes| {
            Some(
                f32::from_be_bytes(bytes.try_into().ok()?)
                    .to_string()
                    .parse::<f64>()
                    .ok()
                    .map_or(Value::Null, Value::from),
            )
        },
        701 => |bytes| Some(Value::from(f64::from_be_bytes(bytes.try_into().ok()?))),
        1082 => |bytes| {
            let days = i64::from(i32::from_be_bytes(bytes.try_into().ok()?));
            Some(postgres_array_date_time(days * 86_400_000))
        },
        1114 | 1184 => |bytes| {
            let micros = i64::from_be_bytes(bytes.try_into().ok()?);
            Some(postgres_array_date_time(micros.div_euclid(1000)))
        },
        1700 => numeric::decode_array_element,
        2950 => |bytes| {
            Some(Value::String(
                Uuid::from_bytes(bytes.try_into().ok()?).to_string(),
            ))
        },
        3802 => |bytes| {
            let (&1, document) = bytes.split_first()? else {
                return None;
            };
            serde_json::from_slice(document).ok()
        },
        _ => return None,
    })
}

fn postgres_array_date_time(postgres_millis: i64) -> Value {
    const EPOCH_DIFFERENCE: i64 = 946_684_800_000;
    const JAVASCRIPT_DATE_LIMIT: u64 = 8_640_000_000_000_000;
    const GREGORIAN_CYCLE: i64 = 146_097 * 86_400_000;

    let unix_millis = postgres_millis + EPOCH_DIFFERENCE;
    if unix_millis.unsigned_abs() > JAVASCRIPT_DATE_LIMIT {
        return Value::Null;
    }
    // Format the time within one Gregorian cycle, then restore the year. This
    // covers JavaScript dates outside Chrono's calendar range as well.
    let stamp = DateTime::from_timestamp_millis(unix_millis.rem_euclid(GREGORIAN_CYCLE))
        .expect("one Gregorian cycle fits in Chrono");
    let year = i64::from(stamp.year()) + 400 * unix_millis.div_euclid(GREGORIAN_CYCLE);
    let date_time = stamp.format("-%m-%dT%H:%M:%S%.3fZ");
    let value = if (0..=9999).contains(&year) {
        format!("{year:04}{date_time}")
    } else {
        format!("{year:+07}{date_time}")
    };
    Value::String(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn postgres_verifies_remote_tls_and_honors_explicit_mode() {
        for (url, expected) in [
            ("postgres://rust@localhost/rust-fixture", PgSslMode::Disable),
            ("postgres://rust@[::1]/rust-fixture", PgSslMode::Disable),
            (
                "postgres://rust@db.rust.example.test/rust-fixture",
                PgSslMode::VerifyFull,
            ),
            (
                "postgres://localhost@db.rust.example.test/rust-fixture",
                PgSslMode::VerifyFull,
            ),
            (
                "postgres://rust@db.rust.example.test/rust-fixture?sslmode=require",
                PgSslMode::VerifyFull,
            ),
            (
                "postgres://rust@db.rust.example.test/rust-fixture?sslmode=disable",
                PgSslMode::Disable,
            ),
            (
                "postgres://rust@db.rust.example.test/rust-fixture?sslmode=no-verify",
                PgSslMode::Require,
            ),
            (
                "postgres://rust@localhost/rust-fixture?sslmode=verify-ca",
                PgSslMode::VerifyCa,
            ),
        ] {
            assert_eq!(
                std::mem::discriminant(&connection_options(url).unwrap().get_ssl_mode()),
                std::mem::discriminant(&expected),
            );
        }

        // DATABASE_SSL_REJECT_UNAUTHORIZED=false relaxes remote default to Require when no root cert is set.
        assert_eq!(
            std::mem::discriminant(
                &connection_options_with_tls(
                    "postgres://rust@db.rust.example.test/rust-fixture",
                    None,
                    Some("false"),
                )
                .unwrap()
                .get_ssl_mode()
            ),
            std::mem::discriminant(&PgSslMode::Require),
        );
        // Missing/nonexistent PGSSLROOTCERT falls back gracefully rather than failing.
        assert_eq!(
            std::mem::discriminant(
                &connection_options_with_tls(
                    "postgres://rust@db.rust.example.test/rust-fixture",
                    Some("/nonexistent/ca.pem"),
                    None,
                )
                .unwrap()
                .get_ssl_mode()
            ),
            std::mem::discriminant(&PgSslMode::VerifyFull),
        );
        // is_local_url matches TypeScript isLocalUrl.
        assert!(is_local_url("postgres://u:p@localhost:5432/db"));
        assert!(is_local_url("postgres://u:p@127.0.0.1:5432/db"));
        assert!(is_local_url("postgres://u:p@[::1]:5432/db"));
        assert!(is_local_url("postgres:///db"));
        assert!(is_local_url(
            "postgres://u:p@db.example.test/db?sslmode=disable"
        ));
        assert!(is_local_url(
            "postgres://u:p@db.example.test/db?host=/var/run/postgresql"
        ));
        assert!(!is_local_url("postgres://u:p@db.example.test:5432/db"));
        assert!(!is_local_url("postgres://u:p@localhost.evil.test:5432/db"));
    }

    #[test]
    fn postgres_config_options_respect_discrete_fields_ssl_overrides_and_env_fallbacks() {
        let discrete = connect_options_from_config_with_env(
            &DatabaseConfig {
                host: Some("db.remote.example.test".to_owned()),
                port: Some(5433),
                database: Some("appdb".to_owned()),
                user: Some("appuser".to_owned()),
                password: Some("apppass".to_owned()),
                ..DatabaseConfig::default()
            },
            None,
            None,
        )
        .unwrap();
        assert_eq!(discrete.get_host(), "db.remote.example.test");
        assert_eq!(discrete.get_port(), 5433);
        assert_eq!(discrete.get_database(), Some("appdb"));
        assert_eq!(discrete.get_username(), "appuser");
        assert_eq!(
            std::mem::discriminant(&discrete.get_ssl_mode()),
            std::mem::discriminant(&PgSslMode::VerifyFull),
        );

        let local_discrete = connect_options_from_config_with_env(
            &DatabaseConfig {
                host: Some("127.0.0.1".to_owned()),
                port: Some(5432),
                database: Some("localdb".to_owned()),
                ..DatabaseConfig::default()
            },
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            std::mem::discriminant(&local_discrete.get_ssl_mode()),
            std::mem::discriminant(&PgSslMode::Disable),
        );

        // Explicit host override from localhost URL to remote host re-evaluates verify-by-default TLS.
        let overridden_host = connect_options_from_config_with_env(
            &DatabaseConfig {
                connection_string: Some("postgres://u@localhost:5432/app".to_owned()),
                host: Some("db.remote.example.test".to_owned()),
                ..DatabaseConfig::default()
            },
            None,
            None,
        )
        .unwrap();
        assert_eq!(overridden_host.get_host(), "db.remote.example.test");
        assert_eq!(
            std::mem::discriminant(&overridden_host.get_ssl_mode()),
            std::mem::discriminant(&PgSslMode::VerifyFull),
        );

        // Explicit DatabaseSsl::Enabled(false) overrides remote verify-by-default.
        let disabled = connect_options_from_config_with_env(
            &DatabaseConfig {
                connection_string: Some("postgres://u@db.remote.example.test:5432/app".to_owned()),
                ssl: Some(DatabaseSsl::Enabled(false)),
                ..DatabaseConfig::default()
            },
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            std::mem::discriminant(&disabled.get_ssl_mode()),
            std::mem::discriminant(&PgSslMode::Disable),
        );

        // Explicit DatabaseSsl::Config with reject_unauthorized = false relaxes to Require.
        let relaxed = connect_options_from_config_with_env(
            &DatabaseConfig {
                host: Some("db.remote.example.test".to_owned()),
                ssl: Some(DatabaseSsl::Config {
                    reject_unauthorized: Some(false),
                    ca: None,
                    key: None,
                    cert: None,
                }),
                ..DatabaseConfig::default()
            },
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            std::mem::discriminant(&relaxed.get_ssl_mode()),
            std::mem::discriminant(&PgSslMode::Require),
        );

        // Unix socket host path sets socket and defaults to Disable TLS.
        let socket = connect_options_from_config_with_env(
            &DatabaseConfig {
                host: Some("/var/run/postgresql".to_owned()),
                database: Some("sockdb".to_owned()),
                ..DatabaseConfig::default()
            },
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            socket.get_socket().map(std::path::PathBuf::as_path),
            Some(std::path::Path::new("/var/run/postgresql"))
        );
        assert_eq!(
            std::mem::discriminant(&socket.get_ssl_mode()),
            std::mem::discriminant(&PgSslMode::Disable),
        );
    }
}
