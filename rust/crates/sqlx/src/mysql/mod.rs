//! MySQL queries bound through the driver, with session-aware positional markers.

use std::{num::NonZeroU32, str::FromStr, sync::Arc, time::Duration};

use chrono::{DateTime, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use futures_util::TryStreamExt;
use molecule_api::{
    config::ConfigProvider,
    database::{
        Cell, DatabaseConfig, DatabaseError, DatabaseProvider, DatabaseSsl, ErrorKind, Field,
        Parameter, QueryResult, Row,
        sql_compatibility::{SqlCapabilities, SqlCapability, SqlFeature, SqlSupport},
    },
    process_lifecycle::{LifecycleClient, Unregister},
    secrets::{ConfigNotConfigured, Definition, Definitions, SecretValue, environment},
};
use sqlx::mysql::types::MySqlTime;
use sqlx::mysql::{
    MySqlConnectOptions, MySqlDatabaseError, MySqlPool, MySqlPoolOptions, MySqlRow, MySqlSslMode,
};
use sqlx::{Column, ConnectOptions, Either, Executor, Row as _, TypeInfo, ValueRef};
use tokio::sync::Mutex;
use url::Url;

use crate::FailureReporter;
use crate::InspectionResult;
use crate::adapter::{ActiveTransactions, implement_pool, register_database_lifecycle};

mod inspection;
mod migrator;
mod parameters;
mod preflight;
mod schema;
pub use inspection::is_read_only_mysql_statement;
use parameters::{Invalid, Syntax};
pub use preflight::{MysqlMigrationIssue, MysqlMigrationRestriction};
pub use schema::{translate_ddl_to_mysql, translate_ddl_to_mysql_checked};

/// Connection limits and pool timeouts for a MySQL bond.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MysqlSettings {
    pub max_connections: NonZeroU32,
    pub acquire_timeout: Duration,
}

impl Default for MysqlSettings {
    fn default() -> Self {
        Self {
            max_connections: NonZeroU32::new(10).expect("default MySQL pool size is positive"),
            acquire_timeout: Duration::from_secs(10),
        }
    }
}

struct ConfiguredMysqlPoolInner {
    config: Arc<dyn ConfigProvider>,
    settings: MysqlSettings,
    reporter: FailureReporter,
    connection: Mutex<Option<Arc<Mysql>>>,
}

/// An application-scoped MySQL pool resolved lazily on first use.
#[derive(Clone)]
pub struct ConfiguredMysqlPool {
    inner: Arc<ConfiguredMysqlPoolInner>,
}

impl ConfiguredMysqlPool {
    pub fn new(config: Arc<dyn ConfigProvider>, reporter: FailureReporter) -> Self {
        Self::with_settings(config, MysqlSettings::default(), reporter)
    }

    pub fn with_settings(
        config: Arc<dyn ConfigProvider>,
        settings: MysqlSettings,
        reporter: FailureReporter,
    ) -> Self {
        Self {
            inner: Arc::new(ConfiguredMysqlPoolInner {
                config,
                settings,
                reporter,
                connection: Mutex::new(None),
            }),
        }
    }

    pub async fn is_open(&self) -> bool {
        self.inner
            .connection
            .lock()
            .await
            .as_ref()
            .is_some_and(|database| !database.pool.is_closed())
    }

    pub async fn pool(&self) -> Result<Arc<Mysql>, DatabaseError> {
        let mut connection = self.inner.connection.lock().await;
        if let Some(pool) = connection
            .as_ref()
            .filter(|database| !database.pool.is_closed())
        {
            return Ok(pool.clone());
        }
        let options = environment_options(|key| self.inner.config.get(key))
            .map_err(|error| self.inner.reporter.driver(Operation::Open, error))?;
        let pool = Arc::new(
            Mysql::open_with_settings(options, self.inner.settings, self.inner.reporter.clone())
                .await?,
        );
        *connection = Some(pool.clone());
        Ok(pool)
    }

    pub async fn close(&self) {
        let mut connection = self.inner.connection.lock().await;
        if let Some(database) = connection.take() {
            database.pool.close().await;
        }
    }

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

impl Database for ConfiguredMysqlPool {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Mysql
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

impl DatabaseProvider for ConfiguredMysqlPool {
    fn pool(&self) -> Arc<dyn Database> {
        Arc::new(self.clone())
    }

    fn create_pool(&self, config: DatabaseConfig) -> Result<Arc<dyn Database>, DatabaseError> {
        Mysql::from_config(config, self.inner.reporter.clone())
    }
}

/// MySQL 8.4 pool with native prepared values.
#[derive(Clone)]
pub struct Mysql {
    pool: MySqlPool,
    reporter: FailureReporter,
    active_transactions: ActiveTransactions,
}

impl Mysql {
    /// Register the MySQL secret definition matching TypeScript `@molecule/api-database-mysql`.
    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(Definition {
            example: Some("mysql://user:pass@localhost:3306/myapp".to_owned()),
            ..Definition::required(
                "MYSQL_URL",
                "MySQL connection URL — connection string for your database instance. Alternatively, set the discrete MYSQL_HOST / MYSQL_PORT / MYSQL_DATABASE / MYSQL_USER / MYSQL_PASSWORD vars instead — either form fully configures the connection on its own.",
            )
        });
    }

    pub fn is_closed(&self) -> bool {
        self.pool.is_closed()
    }

    /// SQL features supported when applying PostgreSQL-dialect migration files.
    pub fn sql_capabilities() -> SqlCapabilities {
        SqlCapabilities::from([
            (SqlFeature::FkReferentialAction, SqlCapability::native(
                "InnoDB enforces CASCADE, SET NULL, RESTRICT and NO ACTION. The runner hoists inline references and refuses SET DEFAULT.",
            )),
            (SqlFeature::PartialIndex, SqlCapability {
                support: SqlSupport::Translated,
                note: Some("The runner applies a full non-unique index on the same columns.".to_owned()),
            }),
            (SqlFeature::UniquePartialIndex, SqlCapability {
                support: SqlSupport::Unsupported,
                note: Some("MySQL cannot preserve the uniqueness predicate. The runner rejects the migration before executing SQL.".to_owned()),
            }),
        ])
    }

    /// Open a MySQL pool using the URL's TLS policy and disable SQL logging.
    pub async fn open(url: &str, reporter: FailureReporter) -> Result<Self, DatabaseError> {
        let options = MySqlConnectOptions::from_str(url)
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Self::open_with(options, reporter).await
    }

    /// Open the configured MySQL database, preferring the URL over discrete settings.
    pub async fn from_environment(reporter: FailureReporter) -> Result<Self, DatabaseError> {
        let options = environment_options(environment)
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Self::open_with(options, reporter).await
    }

    fn from_pool(pool: MySqlPool, reporter: FailureReporter) -> Self {
        Self {
            pool,
            reporter,
            active_transactions: ActiveTransactions::default(),
        }
    }

    /// Open MySQL eagerly from a portable [`DatabaseConfig`].
    pub async fn open_config(
        config: DatabaseConfig,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let pool_cfg = MysqlPoolConfig::from_database_config(&config)?;
        let options = connect_options_from_config(&config)
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        let pool = pool_options(pool_cfg, reporter.clone())
            .connect_with(options)
            .await
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Ok(Self::from_pool(pool, reporter))
    }

    /// Build a concrete lazy MySQL pool from a portable [`DatabaseConfig`].
    /// Requires an active Tokio runtime; for synchronous startup outside a runtime use [`Self::from_config`].
    pub fn connect_lazy(
        config: DatabaseConfig,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let pool_cfg = MysqlPoolConfig::from_database_config(&config)?;
        let options = connect_options_from_config(&config)
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        if tokio::runtime::Handle::try_current().is_err() {
            let reason = std::io::Error::other(
                "Mysql::connect_lazy requires an active Tokio runtime; use Mysql::from_config outside a runtime",
            );
            return Err(reporter.driver(
                Operation::Open,
                sqlx::Error::Configuration(Box::new(reason)),
            ));
        }
        let pool = pool_options(pool_cfg, reporter.clone()).connect_lazy_with(options);
        Ok(Self::from_pool(pool, reporter))
    }

    /// Construct a lazy MySQL pool from a portable [`DatabaseConfig`], matching
    /// `@molecule/api-database-mysql`'s `createPool(config)`. Works both inside and
    /// outside an active Tokio runtime while validating configuration eagerly.
    pub fn from_config(
        config: DatabaseConfig,
        reporter: FailureReporter,
    ) -> Result<Arc<dyn Database>, DatabaseError> {
        let pool_cfg = MysqlPoolConfig::from_database_config(&config)?;
        let options = connect_options_from_config(&config)
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        if tokio::runtime::Handle::try_current().is_ok() {
            let pool = pool_options(pool_cfg, reporter.clone()).connect_lazy_with(options);
            return Ok(Arc::new(Self::from_pool(pool, reporter)));
        }
        Ok(Arc::new(DeferredMysqlPool::new(
            options, pool_cfg, reporter,
        )))
    }

    async fn open_with(
        options: MySqlConnectOptions,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        Self::open_with_settings(options, MysqlSettings::default(), reporter).await
    }

    async fn open_with_settings(
        options: MySqlConnectOptions,
        settings: MysqlSettings,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let pool = standard_pool(settings, reporter.clone())
            .connect_with(isolated_options(options))
            .await
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Ok(Self::from_pool(pool, reporter))
    }

    /// Open the selected database, provisioning it when MySQL confirms it is absent.
    pub async fn open_for_migrations(
        url: &str,
        reporter: FailureReporter,
    ) -> Result<Self, DatabaseError> {
        let configuration = |error| reporter.driver(Operation::Open, error);
        let mut server_url = Url::parse(url)
            .map_err(|error| configuration(sqlx::Error::Configuration(Box::new(error))))?;
        let options =
            isolated_options(MySqlConnectOptions::from_url(&server_url).map_err(configuration)?);
        let initial = match standard_pool(MysqlSettings::default(), reporter.clone())
            .connect_with(options.clone())
            .await
        {
            Ok(pool) => return Ok(Self::from_pool(pool, reporter)),
            Err(error) => error,
        };
        let Some(database) = options.get_database().filter(|name| {
            error_number(&initial) == Some(1049)
                && (1..=64).contains(&name.chars().count())
                && !name.contains(['\0', '/', '\\', '.'])
                && !name.ends_with(' ')
        }) else {
            return Err(configuration(initial));
        };
        server_url.set_path("");
        let server_options = MySqlConnectOptions::from_url(&server_url).map_err(configuration)?;
        let mut admin = isolated_options(server_options)
            .connect()
            .await
            .map_err(configuration)?;
        let identifier = database.replace('`', "``");
        admin
            .execute(format!("CREATE DATABASE IF NOT EXISTS `{identifier}`").as_str())
            .await
            .map_err(|error| reporter.driver(Operation::Migrate, error))?;
        let pool = standard_pool(MysqlSettings::default(), reporter.clone())
            .connect_with(options)
            .await
            .map_err(configuration)?;
        Ok(Self::from_pool(pool, reporter))
    }
}

impl DatabaseProvider for Mysql {
    fn pool(&self) -> Arc<dyn Database> {
        Arc::new(self.clone())
    }

    fn create_pool(&self, config: DatabaseConfig) -> Result<Arc<dyn Database>, DatabaseError> {
        Self::from_config(config, self.reporter.clone())
    }
}

#[derive(Clone, Copy)]
struct MysqlPoolConfig {
    max_connections: u32,
    min_connections: u32,
    acquire_timeout: Duration,
    idle_timeout: Option<Duration>,
}

impl MysqlPoolConfig {
    fn from_settings(settings: MysqlSettings) -> Self {
        Self {
            max_connections: settings.max_connections.get(),
            min_connections: 0,
            acquire_timeout: settings.acquire_timeout,
            idle_timeout: None,
        }
    }

    fn from_database_config(config: &DatabaseConfig) -> Result<Self, DatabaseError> {
        let defaults = MysqlSettings::default();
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
            Some(0) | None => None,
            Some(ms) => Some(Duration::from_millis(ms)),
        };
        Ok(Self {
            max_connections,
            min_connections,
            acquire_timeout,
            idle_timeout,
        })
    }
}

struct DeferredMysqlPool {
    options: MySqlConnectOptions,
    config: MysqlPoolConfig,
    reporter: FailureReporter,
    pool: Mutex<Option<Arc<Mysql>>>,
}

impl DeferredMysqlPool {
    fn new(
        options: MySqlConnectOptions,
        config: MysqlPoolConfig,
        reporter: FailureReporter,
    ) -> Self {
        Self {
            options,
            config,
            reporter,
            pool: Mutex::new(None),
        }
    }

    async fn get_or_init(&self) -> Arc<Mysql> {
        let mut guard = self.pool.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Arc::clone(existing);
        }
        let pool = pool_options(self.config, self.reporter.clone())
            .connect_lazy_with(self.options.clone());
        let database = Arc::new(Mysql::from_pool(pool, self.reporter.clone()));
        *guard = Some(Arc::clone(&database));
        database
    }
}

impl Database for DeferredMysqlPool {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Mysql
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

fn connect_options_from_config(
    config: &DatabaseConfig,
) -> Result<MySqlConnectOptions, sqlx::Error> {
    connect_options_from_config_with_env(config, environment)
}

fn connect_options_from_config_with_env(
    config: &DatabaseConfig,
    lookup: impl Fn(&str) -> Option<SecretValue>,
) -> Result<MySqlConnectOptions, sqlx::Error> {
    let connection_string = config
        .connection_string
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let has_explicit_config = connection_string.is_some()
        || config
            .host
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty())
        || config.port.is_some()
        || config
            .database
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty())
        || config
            .user
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty())
        || config.password.is_some()
        || config.max.is_some()
        || config.min.is_some()
        || config.connection_timeout_millis.is_some()
        || config.idle_timeout_millis.is_some()
        || config.ssl.is_some();

    let mut options = if let Some(url) = connection_string {
        MySqlConnectOptions::from_str(url)?
    } else if has_explicit_config {
        let mut base = MySqlConnectOptions::new();
        if let Some(host) = lookup("MYSQL_HOST").filter(|value| !value.expose().trim().is_empty()) {
            base = base.host(host.expose().trim());
        }
        if let Some(port) = lookup("MYSQL_PORT").filter(|value| !value.expose().trim().is_empty()) {
            base = base.port(
                port.expose()
                    .trim()
                    .parse()
                    .map_err(|error| sqlx::Error::Configuration(Box::new(error)))?,
            );
        }
        if let Some(database) =
            lookup("MYSQL_DATABASE").filter(|value| !value.expose().trim().is_empty())
        {
            base = base.database(database.expose().trim());
        }
        if let Some(username) =
            lookup("MYSQL_USER").filter(|value| !value.expose().trim().is_empty())
        {
            base = base.username(username.expose().trim());
        }
        if let Some(password) = lookup("MYSQL_PASSWORD").filter(|value| !value.expose().is_empty())
        {
            base = base.password(password.expose());
        }
        base
    } else {
        environment_options(lookup)?
    };

    if let Some(host) = config
        .host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        options = options.host(host);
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
        options = apply_mysql_ssl(options, ssl);
    }
    Ok(isolated_options(options))
}

fn apply_mysql_ssl(mut options: MySqlConnectOptions, ssl: &DatabaseSsl) -> MySqlConnectOptions {
    match ssl {
        DatabaseSsl::Enabled(false) => options.ssl_mode(MySqlSslMode::Disabled),
        DatabaseSsl::Enabled(true) => options.ssl_mode(MySqlSslMode::VerifyIdentity),
        DatabaseSsl::Config {
            reject_unauthorized,
            ca,
            key,
            cert,
        } => {
            let mode = if *reject_unauthorized == Some(false) {
                MySqlSslMode::Required
            } else {
                MySqlSslMode::VerifyIdentity
            };
            options = options.ssl_mode(mode);
            if let Some(ca) = ca.as_deref().filter(|s| !s.is_empty()) {
                if ca.contains("-----BEGIN ") {
                    options = options.ssl_ca_from_pem(ca.as_bytes().to_vec());
                } else {
                    options = options.ssl_ca(ca);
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

fn environment_options(
    lookup: impl Fn(&str) -> Option<SecretValue>,
) -> Result<MySqlConnectOptions, sqlx::Error> {
    if let Some(url) = lookup("MYSQL_URL").filter(|value| !value.expose().trim().is_empty()) {
        return MySqlConnectOptions::from_str(url.expose().trim());
    }

    let database = lookup("MYSQL_DATABASE")
        .filter(|value| !value.expose().trim().is_empty())
        .ok_or_else(|| {
            sqlx::Error::Configuration(Box::new(ConfigNotConfigured::new(
                "MYSQL_URL",
                Some("the MySQL database connection"),
            )))
        })?;
    let mut options = MySqlConnectOptions::new().database(database.expose().trim());
    if let Some(host) = lookup("MYSQL_HOST").filter(|value| !value.expose().trim().is_empty()) {
        options = options.host(host.expose().trim());
    }
    if let Some(port) = lookup("MYSQL_PORT").filter(|value| !value.expose().trim().is_empty()) {
        options = options.port(
            port.expose()
                .trim()
                .parse()
                .map_err(|error| sqlx::Error::Configuration(Box::new(error)))?,
        );
    }
    if let Some(username) = lookup("MYSQL_USER").filter(|value| !value.expose().trim().is_empty()) {
        options = options.username(username.expose().trim());
    }
    if let Some(password) = lookup("MYSQL_PASSWORD").filter(|value| !value.expose().is_empty()) {
        options = options.password(password.expose());
    }
    Ok(options)
}

fn isolated_options(options: MySqlConnectOptions) -> MySqlConnectOptions {
    options
        .timezone(Some("+00:00".to_owned()))
        .disable_statement_logging()
}

#[cfg(test)]
mod environment_tests {
    use super::*;

    #[test]
    fn mysql_url_overrides_discrete_environment_settings() {
        let options = environment_options(|key| {
            Some(SecretValue::new(match key {
                "MYSQL_URL" => "mysql://rust-fixture@127.0.0.1:3307/rust-primary",
                _ => panic!("unexpected discrete setting"),
            }))
        })
        .unwrap();
        assert_eq!(options.get_database(), Some("rust-primary"));
        assert_eq!(options.get_port(), 3307);
        assert_eq!(options.get_username(), "rust-fixture");
    }

    #[test]
    fn mysql_discrete_environment_uses_an_explicit_database_and_port() {
        let options = environment_options(|key| {
            Some(SecretValue::new(match key {
                "MYSQL_DATABASE" => "rust-discrete",
                "MYSQL_PORT" => "3308",
                _ => return None,
            }))
        })
        .unwrap();
        assert_eq!(options.get_database(), Some("rust-discrete"));
        assert_eq!(options.get_port(), 3308);
        assert_eq!(options.get_username(), "root");
        assert!(environment_options(|_| None).is_err());
    }

    #[test]
    fn mysql_config_options_fail_fast_when_unconfigured_and_apply_env_and_ssl_overrides() {
        // Empty DatabaseConfig with no env vars fails fast naming MYSQL_URL.
        let missing =
            connect_options_from_config_with_env(&DatabaseConfig::default(), |_| None).unwrap_err();
        assert!(missing.to_string().contains("MYSQL_URL"));

        // Whitespace-only connection_string with no env also fails fast.
        let blank_url = connect_options_from_config_with_env(
            &DatabaseConfig {
                connection_string: Some("   ".to_owned()),
                ..DatabaseConfig::default()
            },
            |_| None,
        )
        .unwrap_err();
        assert!(blank_url.to_string().contains("MYSQL_URL"));

        // Whitespace-only MYSQL_URL falls back cleanly to discrete MYSQL_DATABASE.
        let fallback = connect_options_from_config_with_env(&DatabaseConfig::default(), |key| {
            Some(SecretValue::new(match key {
                "MYSQL_URL" => "   ",
                "MYSQL_DATABASE" => "fallback_db",
                "MYSQL_HOST" => "db.internal.test",
                "MYSQL_PORT" => "3309",
                "MYSQL_USER" => "svc",
                _ => return None,
            }))
        })
        .unwrap();
        assert_eq!(fallback.get_host(), "db.internal.test");
        assert_eq!(fallback.get_port(), 3309);
        assert_eq!(fallback.get_database(), Some("fallback_db"));
        assert_eq!(fallback.get_username(), "svc");

        // Explicit partial config succeeds without MYSQL_URL / MYSQL_DATABASE and applies SSL.
        let explicit = connect_options_from_config_with_env(
            &DatabaseConfig {
                host: Some("discrete-host".to_owned()),
                user: Some("discrete-user".to_owned()),
                ssl: Some(DatabaseSsl::Config {
                    reject_unauthorized: Some(false),
                    ca: None,
                    key: None,
                    cert: None,
                }),
                ..DatabaseConfig::default()
            },
            |_| None,
        )
        .unwrap();
        assert_eq!(explicit.get_host(), "discrete-host");
        assert_eq!(explicit.get_username(), "discrete-user");

        // DatabaseSsl::Enabled(true) and Enabled(false) apply cleanly.
        let tls_on = connect_options_from_config_with_env(
            &DatabaseConfig {
                host: Some("db.remote.test".to_owned()),
                ssl: Some(DatabaseSsl::Enabled(true)),
                ..DatabaseConfig::default()
            },
            |_| None,
        )
        .unwrap();
        assert_eq!(tls_on.get_host(), "db.remote.test");

        let tls_off = connect_options_from_config_with_env(
            &DatabaseConfig {
                host: Some("db.remote.test".to_owned()),
                ssl: Some(DatabaseSsl::Enabled(false)),
                ..DatabaseConfig::default()
            },
            |_| None,
        )
        .unwrap();
        assert_eq!(tls_off.get_host(), "db.remote.test");
    }
}

fn standard_pool(settings: MysqlSettings, reporter: FailureReporter) -> MySqlPoolOptions {
    pool_options(MysqlPoolConfig::from_settings(settings), reporter)
}

fn pool_options(config: MysqlPoolConfig, reporter: FailureReporter) -> MySqlPoolOptions {
    MySqlPoolOptions::new()
        .max_connections(config.max_connections)
        .min_connections(config.min_connections)
        .acquire_timeout(config.acquire_timeout)
        .idle_timeout(config.idle_timeout)
        .after_release(move |connection, _| {
            let reporter = reporter.clone();
            Box::pin(async move {
                for statement in [
                    "ROLLBACK",
                    "SET SESSION autocommit = 1, sql_mode = DEFAULT, time_zone = '+00:00'",
                ] {
                    if let Err(error) = (&mut *connection).execute(statement).await {
                        reporter.driver(Operation::Reset, error);
                        return Ok(false);
                    }
                }
                Ok(true)
            })
        })
}

fn error_number(error: &sqlx::Error) -> Option<u16> {
    error
        .as_database_error()?
        .try_downcast_ref::<MySqlDatabaseError>()
        .map(MySqlDatabaseError::number)
}

implement_pool!(Mysql, sqlx::MySql, Mysql);

async fn query_on<'a>(
    connection: &'a mut sqlx::MySqlConnection,
    reporter: &'a FailureReporter,
    text: &'a str,
    values: &'a [Parameter<'a>],
) -> Result<QueryResult, DatabaseError> {
    Ok(query_with_limit(connection, reporter, text, values, None)
        .await?
        .result)
}

async fn query_with_limit<'a>(
    connection: &'a mut sqlx::MySqlConnection,
    reporter: &'a FailureReporter,
    text: &'a str,
    values: &'a [Parameter<'a>],
    max_rows: Option<usize>,
) -> Result<InspectionResult, DatabaseError> {
    let has_placeholder = text.contains('$') || text.contains('?');
    let syntax = if has_placeholder
        && (text.contains('\\') || text.contains("/*!") || text.contains("/*M!"))
    {
        let (mode, version): (String, String) =
            sqlx::query_as("SELECT @@SESSION.sql_mode, VERSION()")
                .fetch_one(&mut *connection)
                .await
                .map_err(|error| reporter.driver(Operation::Query, error))?;
        Syntax::from_server(&mode, &version)
    } else {
        Syntax::from_server("", "")
    };
    let (text, values) = parameters::bind(text, values, &syntax).map_err(|error| match error {
        Invalid::Parameters => reporter.parameters(),
        Invalid::Transaction => reporter.transaction_required(
            "use a Molecule transaction handle for MySQL transaction control",
        ),
    })?;
    let fields = if max_rows.is_some() {
        use sqlx::Statement as _;
        connection
            .prepare(text.as_ref())
            .await
            .map_err(|error| reporter.driver(Operation::Query, error))?
            .columns()
            .iter()
            .map(|column| Field {
                name: column.name().to_owned(),
                data_type_id: inspection::type_code(column.type_info().name()),
            })
            .collect()
    } else {
        Vec::new()
    };
    let mut query = sqlx::query(text.as_ref()).persistent(false);
    for parameter in values {
        query = match parameter {
            Parameter::Null(_) => query.bind(None::<String>),
            Parameter::Boolean(value) => query.bind(value),
            Parameter::Integer(value) => query.bind(value),
            Parameter::Float(value) => query.bind(value),
            Parameter::Text(value) => query.bind(value),
            Parameter::Bytes(value) => query.bind(value),
            Parameter::Uuid(value) => query.bind(value.to_string()),
            Parameter::Date(value) => query.bind(value),
            Parameter::Timestamp(value) => query.bind(value),
            Parameter::Json(value) => query.bind(sqlx::types::Json(value)),
        };
    }
    let mut rows = connection.fetch_many(query);
    let mut output = QueryResult {
        fields,
        ..QueryResult::default()
    };
    let mut truncated = false;
    while let Some(item) = rows
        .try_next()
        .await
        .map_err(|error| reporter.driver(Operation::Query, error))?
    {
        match item {
            Either::Left(result) => {
                output.row_count = Some(if output.fields.is_empty() {
                    result.rows_affected()
                } else {
                    output.rows.len() as u64
                });
            }
            Either::Right(row) => {
                if max_rows.is_some_and(|limit| output.rows.len() >= limit) {
                    truncated = true;
                    output.row_count = Some(output.rows.len() as u64);
                    break;
                }
                if output.fields.is_empty() {
                    output.fields = row
                        .columns()
                        .iter()
                        .map(|column| Field {
                            name: column.name().to_owned(),
                            data_type_id: inspection::type_code(column.type_info().name()),
                        })
                        .collect();
                }
                output.rows.push(
                    parse_row(&row).map_err(|error| reporter.driver(Operation::Query, error))?,
                );
            }
        }
    }
    Ok(InspectionResult {
        result: output,
        truncated,
    })
}

fn parse_row(row: &MySqlRow) -> Result<Row, sqlx::Error> {
    row.columns()
        .iter()
        .enumerate()
        .map(|(index, column)| {
            let raw = row.try_get_raw(index)?;
            let cell = if raw.is_null() {
                Cell::Null
            } else {
                match column.type_info().name() {
                    "BOOLEAN" => Cell::Boolean(row.try_get(index)?),
                    "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "BIGINT" => {
                        Cell::Integer(row.try_get(index)?)
                    }
                    "TINYINT UNSIGNED" | "SMALLINT UNSIGNED" | "MEDIUMINT UNSIGNED"
                    | "INT UNSIGNED" | "BIGINT UNSIGNED" | "YEAR" | "BIT" => {
                        let number = row.try_get_unchecked::<u64, _>(index)?;
                        i64::try_from(number)
                            .map_or_else(|_| Cell::Text(number.to_string()), Cell::Integer)
                    }
                    "FLOAT" => Cell::Float(f64::from(row.try_get::<f32, _>(index)?)),
                    "DOUBLE" => Cell::Float(row.try_get(index)?),
                    "TIMESTAMP" => Cell::Text(
                        row.try_get::<DateTime<Utc>, _>(index)?
                            .to_rfc3339_opts(SecondsFormat::Millis, true),
                    ),
                    "DATETIME" => Cell::Text(row.try_get::<NaiveDateTime, _>(index)?.to_string()),
                    "DATE" => Cell::Text(row.try_get::<NaiveDate, _>(index)?.to_string()),
                    "TIME" => Cell::Text(row.try_get::<MySqlTime, _>(index)?.to_string()),
                    "DECIMAL" => Cell::Text(
                        row.try_get::<sqlx::types::BigDecimal, _>(index)?
                            .to_string(),
                    ),
                    "JSON" => Cell::Json(
                        row.try_get::<sqlx::types::Json<serde_json::Value>, _>(index)?
                            .0,
                    ),
                    "BINARY" | "VARBINARY" | "TINYBLOB" | "BLOB" | "MEDIUMBLOB" | "LONGBLOB"
                    | "GEOMETRY" => Cell::Bytes(row.try_get_unchecked(index)?),
                    _ => Cell::Text(row.try_get_unchecked(index)?),
                }
            };
            Ok((column.name().to_owned(), cell))
        })
        .collect()
}
