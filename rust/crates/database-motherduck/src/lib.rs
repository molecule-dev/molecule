//! Typed native MotherDuck database connections through the signed MotherDuck extension,
//! with `SqlDialect::DuckDb`, `md:db?param=val` parsing, arbitrary `config` overrides,
//! DuckDB JSON-column parsing, migrations, lifecycle hooks, and redacted `BondFailures`.

pub mod migrator;

use std::{
    collections::{BTreeMap, BTreeSet},
    env, fmt,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
    time::Duration,
};

use duckdb::{Config as EngineConfig, Connection as Engine};
use molecule_api::{
    analytics::{BondFailure, BondFailures},
    bond::Registry,
    database::{
        Cell, Connection, Database, DatabaseError, DatabaseFuture, ErrorKind, Parameter, PoolStats,
        QueryResult, SqlDialect, Transaction,
        migration::{MigrationFuture, MigrationPlan, Migrator},
        sql_compatibility::{SqlCapabilities, SqlCapability, SqlFeature, SqlSupport},
    },
    process_lifecycle::{Check, Hook, LifecycleClient, PROCESS_LIFECYCLE, Unregister},
    secrets::{ConfigNotConfigured, Definition, Definitions, SecretValue},
};
pub use molecule_api_database_duckdb::{
    DuckDb, DuckDbStore, TranslateError, UnsupportedSqlFeature, create_store, is_idempotency_error,
    parse_json_columns, translate_ddl_to_duckdb,
};

pub use migrator::MotherduckMigrator;

/// Default environment variable holding the MotherDuck authentication token.
pub const DEFAULT_TOKEN_ENV: &str = "MOTHERDUCK_TOKEN";

/// Default `md:` connection string when `MOTHERDUCK_DATABASE` is unset.
pub const DEFAULT_CONNECTION_STRING: &str = "md:";

/// Default connection acquire wait timeout matching TypeScript `MotherduckConfig.acquireTimeoutMillis`.
pub const DEFAULT_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(30);

const BOND_NAME: &str = "database-motherduck";

/// Register MotherDuck secret definitions with the application secrets registry.
pub fn register_secrets(definitions: &Definitions) {
    let mut token = Definition::required(
        DEFAULT_TOKEN_ENV,
        "MotherDuck token — Create one in the MotherDuck UI (app.motherduck.com): Settings → \"+ Create token\". Read/Write by default, or Read Scaling; expiry optional.",
    );
    token.help_url = Some(
        "https://motherduck.com/docs/key-tasks/authenticating-and-connecting-to-motherduck/authenticating-to-motherduck"
            .to_owned(),
    );
    token.example =
        Some("eyJhbGciOiJSUzI1NiIs… (the token the UI shows once at creation)".to_owned());
    definitions.register(token);

    definitions.register(Definition {
        key: "MOTHERDUCK_DATABASE".to_owned(),
        description:
            "MotherDuck database — The md: connection string: \"md:\" for the default database, or \"md:my_db\"."
                .to_owned(),
        required: false,
        help_url: None,
        pattern: None,
        example: Some("md:my_db".to_owned()),
        default: Some(SecretValue::new(DEFAULT_CONNECTION_STRING)),
    });
}

/// MotherDuck's SQL capability declaration (identical to DuckDB's engine capabilities).
pub fn sql_capabilities() -> SqlCapabilities {
    let mut caps = SqlCapabilities::new();
    caps.insert(
        SqlFeature::FkReferentialAction,
        SqlCapability {
            support: SqlSupport::Unsupported,
            note: Some(
                "DuckDB rejects ON DELETE and ON UPDATE CASCADE, SET NULL and SET DEFAULT at \
                 parse time and has no triggers, so a cascading or nulling delete cannot be \
                 reproduced. Select a database provider that enforces referential actions, or \
                 remove the resource whose schema needs them."
                    .to_owned(),
            ),
        },
    );
    caps.insert(
        SqlFeature::PartialIndex,
        SqlCapability {
            support: SqlSupport::Translated,
            note: Some(
                "Applied as a full index on the same columns. The WHERE clause only narrows \
                 which rows the index covers, so query results are identical without it."
                    .to_owned(),
            ),
        },
    );
    caps.insert(
        SqlFeature::UniquePartialIndex,
        SqlCapability {
            support: SqlSupport::Translated,
            note: Some(
                "Applied as a UNIQUE index over CASE WHEN <predicate> THEN <column> END for each \
                 indexed column. Rows outside the predicate get NULL keys, which DuckDB keeps \
                 distinct, so exactly the rows PostgreSQL would constrain are constrained."
                    .to_owned(),
            ),
        },
    );
    caps
}

/// Resolve the `md:` connection string: explicit override, then `MOTHERDUCK_DATABASE`, then `md:`.
pub fn choose_connection_string(explicit: Option<&str>) -> String {
    if let Some(value) = explicit.filter(|value| !value.is_empty()) {
        return value.to_owned();
    }
    env::var("MOTHERDUCK_DATABASE")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_CONNECTION_STRING.to_owned())
}

/// Resolve the MotherDuck token: explicit override, then `token_env` (default `MOTHERDUCK_TOKEN`),
/// then lowercase `motherduck_token`.
pub fn resolve_token(explicit: Option<&str>, token_env: Option<&str>) -> Option<String> {
    if let Some(value) = explicit.filter(|value| !value.is_empty()) {
        return Some(value.to_owned());
    }
    env::var(token_env.unwrap_or(DEFAULT_TOKEN_ENV))
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            env::var("motherduck_token")
                .ok()
                .filter(|value| !value.is_empty())
        })
}

/// A database name accepted by the MotherDuck connection and archive adapters.
#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct DatabaseName(String);

impl DatabaseName {
    pub fn new(value: &str) -> Result<Self, DatabaseError> {
        let name = value
            .get(..3)
            .filter(|prefix| prefix.eq_ignore_ascii_case("md:"))
            .map_or(value, |_| &value[3..]);
        if name.is_empty()
            || name.len() > 128
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            return Err(failure(ErrorKind::InvalidParameters));
        }
        Ok(Self(name.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Parsed representation of a MotherDuck `md:[db][?param=val&...]` connection string.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParsedConnectionString {
    pub database: Option<DatabaseName>,
    pub params: BTreeMap<String, String>,
}

impl ParsedConnectionString {
    /// Return the base `md:` or `md:<database>` connection target without query parameters.
    pub fn canonical_connection_string(&self) -> String {
        format!(
            "md:{}",
            self.database.as_ref().map_or("", DatabaseName::as_str)
        )
    }
}

/// Parse a MotherDuck `md:` connection string with optional database name and `?param=val`
/// query parameters (e.g. `md:`, `md:my_db`, `md:my_db?session_name=app&saas_mode=true`).
///
/// Rejects non-`md:` strings, fragments (`#`), invalid database names, malformed percent-encoding,
/// control characters, duplicate keys, and reserved security keys (`motherduck_token`,
/// `extension_directory`, `enable_external_access`, `allowed_directories`, etc.).
pub fn parse_connection_string(raw: &str) -> Result<ParsedConnectionString, DatabaseError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('#')
        || trimmed.chars().any(char::is_control)
        || !trimmed
            .get(..3)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("md:"))
    {
        return Err(failure(ErrorKind::InvalidParameters));
    }

    let rest = &trimmed[3..];
    let (db_part, query_part) = match rest.split_once('?') {
        Some((db, query)) => (db, Some(query)),
        None => (rest, None),
    };

    let database = if db_part.is_empty() {
        None
    } else {
        Some(DatabaseName::new(db_part)?)
    };

    let mut params = BTreeMap::new();
    let mut seen_lower = BTreeSet::new();
    if let Some(query) = query_part {
        if query.is_empty() {
            return Err(failure(ErrorKind::InvalidParameters));
        }
        for pair in query.split('&') {
            if pair.is_empty() {
                return Err(failure(ErrorKind::InvalidParameters));
            }
            let (raw_key, raw_value) = pair
                .split_once('=')
                .ok_or_else(|| failure(ErrorKind::InvalidParameters))?;
            let key = percent_decode(raw_key)?;
            let value = percent_decode(raw_value)?;
            validate_setting(&key, &value)?;
            let lower = key.to_ascii_lowercase();
            if !seen_lower.insert(lower) {
                return Err(failure(ErrorKind::InvalidParameters));
            }
            params.insert(key, value);
        }
    }

    Ok(ParsedConnectionString { database, params })
}

/// Validate a DuckDB / MotherDuck connection setting key and value, refusing reserved
/// security-critical settings (`motherduck_token`, `extension_directory`,
/// `autoinstall_known_extensions`, `autoload_known_extensions`, `enable_external_access`,
/// `allowed_directories`).
pub fn validate_setting(key: &str, value: &str) -> Result<(), DatabaseError> {
    let lower = key.to_ascii_lowercase();
    if key.is_empty()
        || key.len() > 128
        || value.len() > 4_096
        || !key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        || value.chars().any(char::is_control)
        || matches!(
            lower.as_str(),
            "motherduck_token"
                | "extension_directory"
                | "autoinstall_known_extensions"
                | "autoload_known_extensions"
                | "enable_external_access"
                | "allowed_directories"
        )
    {
        return Err(failure(ErrorKind::InvalidParameters));
    }
    Ok(())
}

/// An explicit extension installation, remote database, service credential, and config overrides.
#[derive(Clone)]
pub struct Config {
    extensions: PathBuf,
    name: Option<DatabaseName>,
    token: String,
    config: BTreeMap<String, String>,
    acquire_timeout: Duration,
    failures: Option<Arc<BondFailures>>,
}

impl fmt::Debug for Config {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Config")
            .field("extensions", &self.extensions)
            .field("name", &self.name)
            .field("token", &"[REDACTED]")
            .field("config", &self.config)
            .field("acquire_timeout", &self.acquire_timeout)
            .finish()
    }
}

impl Config {
    /// Register MotherDuck secret definitions with the application secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        register_secrets(definitions);
    }

    pub fn new(
        extensions: PathBuf,
        name: Option<DatabaseName>,
        token: String,
    ) -> Result<Self, DatabaseError> {
        if token.is_empty()
            || token.len() > 16_384
            || token.chars().any(char::is_control)
            || !extensions.is_absolute()
            || !extensions.is_dir()
            || !extensions.to_str().is_some_and(|path| !path.contains('\0'))
        {
            return Err(failure(ErrorKind::InvalidParameters));
        }
        Ok(Self {
            extensions,
            name,
            token,
            config: BTreeMap::new(),
            acquire_timeout: DEFAULT_ACQUIRE_TIMEOUT,
            failures: None,
        })
    }

    /// Construct a MotherDuck configuration from an `md:[db][?param=val&...]` connection string.
    pub fn from_connection_string(
        extensions: PathBuf,
        connection_string: &str,
        token: String,
    ) -> Result<Self, DatabaseError> {
        let parsed = parse_connection_string(connection_string)?;
        let cfg = Self::new(extensions, parsed.database, token)?;
        cfg.with_config(parsed.params)
    }

    /// Resolve the same database and token bindings used by the Node adapter.
    pub fn from_env(extensions: PathBuf, token_key: Option<&str>) -> Result<Self, DatabaseError> {
        let token = resolve_token(None, token_key).ok_or_else(|| {
            DatabaseError::new(
                ErrorKind::InvalidParameters,
                None,
                Some(Box::new(ConfigNotConfigured::new(
                    DEFAULT_TOKEN_ENV,
                    Some("the MotherDuck database"),
                ))),
            )
        })?;
        let raw_db = env::var("MOTHERDUCK_DATABASE").ok();
        let trimmed = raw_db.as_deref().map(str::trim).unwrap_or("");
        if trimmed.is_empty() {
            return Self::new(extensions, None, token);
        }
        if trimmed
            .get(..3)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("md:"))
        {
            return Self::from_connection_string(extensions, trimmed, token);
        }
        let name = DatabaseName::new(trimmed)?;
        Self::new(extensions, Some(name), token)
    }

    /// Attach a single extra DuckDB/MotherDuck connection setting (e.g. `session_name`,
    /// `dbinstance_inactivity_ttl`, `connection_timeout`).
    pub fn with_setting(
        mut self,
        key: impl Into<String>,
        value: impl Into<String>,
    ) -> Result<Self, DatabaseError> {
        let key = key.into();
        let value = value.into();
        validate_setting(&key, &value)?;
        self.config.insert(key, value);
        Ok(self)
    }

    /// Merge arbitrary DuckDB/MotherDuck `config` overrides (matching TypeScript `MotherduckConfig.config`).
    pub fn with_config(
        mut self,
        overrides: BTreeMap<String, String>,
    ) -> Result<Self, DatabaseError> {
        for (key, value) in overrides {
            validate_setting(&key, &value)?;
            self.config.insert(key, value);
        }
        Ok(self)
    }

    /// Set the connection acquire timeout (defaults to 30s).
    pub fn with_acquire_timeout(mut self, timeout: Duration) -> Result<Self, DatabaseError> {
        if timeout.is_zero() {
            return Err(failure(ErrorKind::InvalidParameters));
        }
        self.acquire_timeout = timeout;
        Ok(self)
    }

    /// Attach redacted failure telemetry under bond `"database-motherduck"`.
    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }

    /// Return the configured database name, if any.
    pub fn database_name(&self) -> Option<&DatabaseName> {
        self.name.as_ref()
    }

    /// Return the base `md:` connection string for this configuration.
    pub fn connection_string(&self) -> String {
        format!("md:{}", self.name.as_ref().map_or("", DatabaseName::as_str))
    }

    /// Return the merged DuckDB/MotherDuck configuration overrides.
    pub fn config(&self) -> &BTreeMap<String, String> {
        &self.config
    }

    /// Return the configured acquire timeout.
    pub fn acquire_timeout(&self) -> Duration {
        self.acquire_timeout
    }

    /// Build the native DuckDB [`EngineConfig`] applying extension security defaults, the token,
    /// and all merged `config` overrides.
    pub fn build_engine_config(&self) -> Result<EngineConfig, DatabaseError> {
        let mut options = engine_config(&self.extensions)?
            .with("motherduck_token", &self.token)
            .map_err(|_| failure(ErrorKind::InvalidParameters))?;
        for (key, value) in &self.config {
            options = options
                .with(key, value)
                .map_err(|_| failure(ErrorKind::InvalidParameters))?;
        }
        Ok(options)
    }

    /// Open one leased native MotherDuck connection using the installed signed extension.
    pub async fn open(self) -> Result<Motherduck, DatabaseError> {
        self.open_with_directory(None).await
    }

    /// Allow export and import only within the caller's existing scratch directory.
    pub async fn open_in_directory(self, directory: PathBuf) -> Result<Motherduck, DatabaseError> {
        self.open_with_directory(Some(directory)).await
    }

    async fn open_with_directory(
        self,
        directory: Option<PathBuf>,
    ) -> Result<Motherduck, DatabaseError> {
        let failures = self.failures.clone();
        let opened = DuckDb::with_native_connection(move || {
            let directory = directory.as_deref().map(canonical_directory).transpose()?;
            let options = self.build_engine_config()?;
            let database = self.connection_string();
            let engine = Engine::open_with_flags(database, options)
                .map_err(|_| failure(ErrorKind::Connection))?;
            restrict_filesystem(&engine, directory.as_deref())?;
            Ok(engine)
        })
        .await;
        match opened {
            Ok(duckdb) => Ok(Motherduck {
                database: Arc::new(duckdb),
                failures,
            }),
            Err(error) => {
                track_failure(failures.as_deref(), "connect", error.kind());
                Err(error)
            }
        }
    }
}

/// MotherDuck database pool handle wiring `SqlDialect::DuckDb`, JSON-column parsing,
/// migrations, process-lifecycle hooks, and redacted [`BondFailures`] telemetry.
#[derive(Clone)]
pub struct Motherduck {
    database: Arc<dyn Database>,
    failures: Option<Arc<BondFailures>>,
}

impl Motherduck {
    /// Wrap an open [`DuckDb`] handle as a MotherDuck pool (`SqlDialect::DuckDb`).
    pub fn from_duckdb(database: Arc<DuckDb>) -> Self {
        Self {
            database,
            failures: None,
        }
    }

    /// Wrap any [`Database`] implementation as a MotherDuck pool (`SqlDialect::DuckDb`).
    pub fn from_database(database: Arc<dyn Database>) -> Self {
        Self {
            database,
            failures: None,
        }
    }

    /// Attach redacted failure telemetry under bond `"database-motherduck"`.
    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }

    /// Construct a DuckDB/MotherDuck [`DuckDbStore`] backed by this pool (automatically parsing
    /// DuckDB `JSON` columns back into structured JSON values on reads).
    pub fn store(self: &Arc<Self>) -> DuckDbStore {
        create_store(Arc::clone(self) as Arc<dyn Database>)
    }

    /// Construct a [`MotherduckMigrator`] bound to this pool and its failure tracker.
    pub fn migrator(self: &Arc<Self>) -> MotherduckMigrator {
        let migrator = MotherduckMigrator::new(Arc::clone(self) as Arc<dyn Database>);
        match &self.failures {
            Some(failures) => migrator.with_failure_tracking(Arc::clone(failures)),
            None => migrator,
        }
    }

    /// Introspect `information_schema.columns` for `JSON`-typed columns on `table` (lowercased).
    pub async fn json_columns_for_table(
        &self,
        table: &str,
    ) -> Result<BTreeSet<String>, DatabaseError> {
        let result = self
            .query(
                "SELECT column_name FROM information_schema.columns WHERE table_name = ? AND data_type = 'JSON'",
                &[Parameter::Text(table)],
            )
            .await?;
        Ok(result
            .rows
            .into_iter()
            .filter_map(|row| match row.get("column_name") {
                Some(Cell::Text(name)) => Some(name.to_ascii_lowercase()),
                _ => None,
            })
            .collect())
    }

    /// Execute a query and parse the named DuckDB `JSON` columns (which DuckDB returns as
    /// `VARCHAR`) into [`Cell::Json`] values, preserving malformed JSON as [`Cell::Text`].
    pub async fn query_with_json_columns(
        &self,
        text: &str,
        parameters: &[Parameter<'_>],
        json_columns: &BTreeSet<String>,
    ) -> Result<QueryResult, DatabaseError> {
        let mut result = self.query(text, parameters).await?;
        parse_json_columns(&mut result.rows, json_columns);
        Ok(result)
    }

    /// Register readiness (`SELECT 1`, critical, 2s) and shutdown (`close()`, order 40, 10s) hooks
    /// when a process lifecycle provider is already bonded.
    pub fn register_lifecycle(self: &Arc<Self>, registry: &Registry) -> Option<[Unregister; 2]> {
        registry.get(PROCESS_LIFECYCLE)?;
        Some(self.register_lifecycle_deferred(registry))
    }

    /// Queue readiness and shutdown hooks before the process lifecycle provider is bonded.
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
}

struct MotherduckConnection {
    inner: Box<dyn Connection>,
    failures: Option<Arc<BondFailures>>,
}

impl Connection for MotherduckConnection {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::DuckDb
    }

    fn query<'a>(
        &'a mut self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        let failures = self.failures.clone();
        Box::pin(async move {
            let result = self.inner.query(text, parameters).await;
            if let Err(ref err) = result {
                track_failure(failures.as_deref(), "query", err.kind());
            }
            result
        })
    }
}

struct MotherduckTransaction {
    inner: Box<dyn Transaction>,
    failures: Option<Arc<BondFailures>>,
}

impl Connection for MotherduckTransaction {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::DuckDb
    }

    fn query<'a>(
        &'a mut self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        let failures = self.failures.clone();
        Box::pin(async move {
            let result = self.inner.query(text, parameters).await;
            if let Err(ref err) = result {
                track_failure(failures.as_deref(), "query", err.kind());
            }
            result
        })
    }
}

impl Transaction for MotherduckTransaction {
    fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn Transaction + '_>> {
        self.inner.begin_nested()
    }

    fn commit<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        let MotherduckTransaction { inner, failures } = *self;
        Box::pin(async move {
            let result = inner.commit().await;
            if let Err(ref err) = result {
                track_failure(failures.as_deref(), "commit", err.kind());
            }
            result
        })
    }

    fn rollback<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        let MotherduckTransaction { inner, failures } = *self;
        Box::pin(async move {
            let result = inner.rollback().await;
            if let Err(ref err) = result {
                track_failure(failures.as_deref(), "rollback", err.kind());
            }
            result
        })
    }
}

impl Database for Motherduck {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::DuckDb
    }

    fn query<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        let failures = self.failures.clone();
        Box::pin(async move {
            let result = self.database.query(text, parameters).await;
            if let Err(ref err) = result {
                track_failure(failures.as_deref(), "query", err.kind());
            }
            result
        })
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        let failures = self.failures.clone();
        Box::pin(async move {
            match self.database.connect().await {
                Ok(inner) => {
                    Ok(Box::new(MotherduckConnection { inner, failures }) as Box<dyn Connection>)
                }
                Err(err) => {
                    track_failure(failures.as_deref(), "connect", err.kind());
                    Err(err)
                }
            }
        })
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        let failures = self.failures.clone();
        Box::pin(async move {
            match self.database.begin().await {
                Ok(inner) => {
                    Ok(Box::new(MotherduckTransaction { inner, failures }) as Box<dyn Transaction>)
                }
                Err(err) => {
                    track_failure(failures.as_deref(), "begin", err.kind());
                    Err(err)
                }
            }
        })
    }

    fn begin_schema<'a>(&'a self, resource: &'a str) -> DatabaseFuture<'a, Box<dyn Transaction>> {
        let failures = self.failures.clone();
        Box::pin(async move {
            match self.database.begin_schema(resource).await {
                Ok(inner) => {
                    Ok(Box::new(MotherduckTransaction { inner, failures }) as Box<dyn Transaction>)
                }
                Err(err) => {
                    track_failure(failures.as_deref(), "begin", err.kind());
                    Err(err)
                }
            }
        })
    }

    fn schema_query<'a>(
        &'a self,
        resource: &'a str,
        text: &'a str,
    ) -> DatabaseFuture<'a, QueryResult> {
        let failures = self.failures.clone();
        Box::pin(async move {
            let result = self.database.schema_query(resource, text).await;
            if let Err(ref err) = result {
                track_failure(failures.as_deref(), "query", err.kind());
            }
            result
        })
    }

    fn stats(&self) -> Option<PoolStats> {
        self.database.stats()
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        self.database.close()
    }
}

impl Migrator for Motherduck {
    fn migrate<'a>(&'a self, plan: &'a MigrationPlan) -> MigrationFuture<'a> {
        Box::pin(migrator::run_migrations(
            self,
            self.failures.as_deref(),
            plan,
        ))
    }
}

fn track_failure(failures: Option<&BondFailures>, operation: &'static str, kind: ErrorKind) {
    if let Some(collector) = failures {
        collector.track(BondFailure {
            bond: BOND_NAME,
            operation,
            error_name: error_kind_label(kind),
            message: None,
            detail: None,
        });
    }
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

fn percent_decode(input: &str) -> Result<String, DatabaseError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(failure(ErrorKind::InvalidParameters));
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3])
                .map_err(|_| failure(ErrorKind::InvalidParameters))?;
            let byte =
                u8::from_str_radix(hex, 16).map_err(|_| failure(ErrorKind::InvalidParameters))?;
            if byte == 0 {
                return Err(failure(ErrorKind::InvalidParameters));
            }
            out.push(byte);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| failure(ErrorKind::InvalidParameters))
}

fn engine_config(extensions: &Path) -> Result<EngineConfig, DatabaseError> {
    let path = extensions
        .to_str()
        .ok_or_else(|| failure(ErrorKind::InvalidParameters))?;
    EngineConfig::default()
        .enable_external_access(true)
        .and_then(|options| options.with("extension_directory", path))
        .and_then(|options| options.with("autoinstall_known_extensions", "false"))
        .and_then(|options| options.with("autoload_known_extensions", "true"))
        .and_then(|options| options.max_memory("1GB"))
        .and_then(|options| options.threads(4))
        .map_err(|_| failure(ErrorKind::InvalidParameters))
}

fn canonical_directory(directory: &Path) -> Result<String, DatabaseError> {
    directory
        .canonicalize()
        .ok()
        .filter(|path| path.is_dir())
        .and_then(|path| path.to_str().map(str::to_owned))
        .ok_or_else(|| failure(ErrorKind::InvalidParameters))
}

fn restrict_filesystem(engine: &Engine, allowed: Option<&str>) -> Result<(), DatabaseError> {
    if let Some(directory) = allowed {
        let path = directory.trim_end_matches('/').replace('\'', "''");
        engine
            .execute_batch(&format!("SET allowed_directories = ['{path}/']"))
            .map_err(|_| failure(ErrorKind::Connection))?;
    }
    engine
        .execute_batch("SET enable_external_access = false")
        .map_err(|_| failure(ErrorKind::Connection))
}

fn failure(kind: ErrorKind) -> DatabaseError {
    DatabaseError::new(kind, None, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires the native signed MotherDuck extension and access to its version endpoint"]
    fn motherduck_official_extension_loads_on_the_pinned_native_engine() {
        let directory = PathBuf::from(env::var_os("MOLECULE_TEST_MOTHERDUCK_EXTENSIONS").unwrap());
        let engine = Engine::open_in_memory_with_flags(engine_config(&directory).unwrap()).unwrap();
        engine.execute_batch("LOAD motherduck").unwrap();
        let installed: bool = engine
            .query_row(
                "SELECT loaded FROM duckdb_extensions() WHERE extension_name = 'motherduck'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(installed);
    }

    #[test]
    fn motherduck_archive_mount_limits_file_access_to_its_scratch_directory() {
        let engine = Engine::open_in_memory().unwrap();
        let fixture = tempfile::tempdir().unwrap();
        let allowed = fixture.path().join("inside");
        std::fs::create_dir(&allowed).unwrap();
        let inside = allowed.join("rust-visible.csv");
        let outside = fixture.path().join("rust-private.csv");
        std::fs::write(&inside, "id\n7\n").unwrap();
        std::fs::write(&outside, "id\n8\n").unwrap();
        restrict_filesystem(&engine, Some(&canonical_directory(&allowed).unwrap())).unwrap();
        let read = |path: &Path| {
            engine.query_row(
                "SELECT id FROM read_csv(?, header = true)",
                [path.to_str().unwrap()],
                |row| row.get::<_, i64>(0),
            )
        };
        assert_eq!(read(&inside).unwrap(), 7);
        assert!(read(&outside).is_err());
    }
}
