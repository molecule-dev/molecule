//! Typed native database connections through the signed MotherDuck extension.

use std::{
    env,
    path::{Path, PathBuf},
};

use duckdb::{Config as EngineConfig, Connection as Engine};
use molecule_api::database::{DatabaseError, ErrorKind};
use molecule_api_database_duckdb::DuckDb;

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
pub struct Config {
    extensions: PathBuf,
    name: Option<DatabaseName>,
    token: String,
}

impl Config {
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
        })
    }

    /// Resolve the same database and token bindings used by the Node adapter.
    pub fn from_env(extensions: PathBuf, token_key: Option<&str>) -> Result<Self, DatabaseError> {
        let token = env::var(token_key.unwrap_or("MOTHERDUCK_TOKEN"))
            .or_else(|_| env::var("motherduck_token"))
            .map_err(|_| failure(ErrorKind::InvalidParameters))?;
        let name = env::var("MOTHERDUCK_DATABASE").ok();
        let name = name
            .as_deref()
            .filter(|name| !name.is_empty() && !name.eq_ignore_ascii_case("md:"))
            .map(DatabaseName::new)
            .transpose()?;
        Self::new(extensions, name, token)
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
            let options = engine_config(&self.extensions)?
                .with("motherduck_token", self.token)
                .map_err(|_| failure(ErrorKind::InvalidParameters))?;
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
