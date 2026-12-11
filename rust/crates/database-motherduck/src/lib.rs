//! Typed native database connections through the signed MotherDuck extension.

use std::{
    collections::BTreeMap,
    env, fmt,
    path::{Path, PathBuf},
};

use duckdb::{Config as EngineConfig, Connection as Engine};
use molecule_api::{
    database::{
        DatabaseError, ErrorKind,
        sql_compatibility::{SqlCapabilities, SqlCapability, SqlFeature, SqlSupport},
    },
    secrets::{ConfigNotConfigured, Definition, Definitions, SecretValue},
};
use molecule_api_database_duckdb::DuckDb;

/// Default environment variable holding the MotherDuck authentication token.
pub const DEFAULT_TOKEN_ENV: &str = "MOTHERDUCK_TOKEN";

/// Default `md:` connection string when `MOTHERDUCK_DATABASE` is unset.
pub const DEFAULT_CONNECTION_STRING: &str = "md:";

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

/// An explicit extension installation, remote database, and service credential.
#[derive(Clone)]
pub struct Config {
    extensions: PathBuf,
    name: Option<DatabaseName>,
    token: String,
    settings: BTreeMap<String, String>,
}

impl fmt::Debug for Config {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Config")
            .field("extensions", &self.extensions)
            .field("name", &self.name)
            .field("token", &"[REDACTED]")
            .field("settings", &self.settings)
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
            settings: BTreeMap::new(),
        })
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
        let name = env::var("MOTHERDUCK_DATABASE").ok();
        let name = name
            .as_deref()
            .filter(|name| !name.is_empty() && !name.eq_ignore_ascii_case("md:"))
            .map(DatabaseName::new)
            .transpose()?;
        Self::new(extensions, name, token)
    }

    /// Attach an extra DuckDB/MotherDuck connection setting (e.g. `session_name`,
    /// `dbinstance_inactivity_ttl`, `connection_timeout`).
    pub fn with_setting(
        mut self,
        key: impl Into<String>,
        value: impl Into<String>,
    ) -> Result<Self, DatabaseError> {
        let key = key.into();
        let value = value.into();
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
        self.settings.insert(key, value);
        Ok(self)
    }

    /// Return the configured database name, if any.
    pub fn database_name(&self) -> Option<&DatabaseName> {
        self.name.as_ref()
    }

    /// Return the `md:` connection string for this configuration.
    pub fn connection_string(&self) -> String {
        format!("md:{}", self.name.as_ref().map_or("", DatabaseName::as_str))
    }

    /// Open one leased native connection using the installed signed extension.
    pub async fn open(self) -> Result<DuckDb, DatabaseError> {
        self.open_with_directory(None).await
    }

    /// Allow export and import only within the caller's existing scratch directory.
    pub async fn open_in_directory(self, directory: PathBuf) -> Result<DuckDb, DatabaseError> {
        self.open_with_directory(Some(directory)).await
    }

    async fn open_with_directory(
        self,
        directory: Option<PathBuf>,
    ) -> Result<DuckDb, DatabaseError> {
        DuckDb::with_native_connection(move || {
            let directory = directory.as_deref().map(canonical_directory).transpose()?;
            let mut options = engine_config(&self.extensions)?
                .with("motherduck_token", self.token)
                .map_err(|_| failure(ErrorKind::InvalidParameters))?;
            for (key, value) in &self.settings {
                options = options
                    .with(key, value)
                    .map_err(|_| failure(ErrorKind::InvalidParameters))?;
            }
            let database = format!("md:{}", self.name.as_ref().map_or("", DatabaseName::as_str));
            let engine = Engine::open_with_flags(database, options)
                .map_err(|_| failure(ErrorKind::Connection))?;
            restrict_filesystem(&engine, directory.as_deref())?;
            Ok(engine)
        })
        .await
    }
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
