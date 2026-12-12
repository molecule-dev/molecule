//! Archive explicitly declared MotherDuck databases as database exports.

mod files;
mod restore;

use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::Arc,
};

use async_trait::async_trait;
use molecule_api::{
    analytics::BondFailures,
    database::Database,
    project_archive::{
        CaptureInput, Detail, Error, ExternalCapture, ExternalRecord, ExternalRestore,
        ExternalStateProvider, Metadata, Part,
    },
};
use molecule_api_database_motherduck::{Config, DatabaseName};

pub const KIND: &str = "motherduck";
pub const DEFAULT_TOKEN_ENV: &str = "MOTHERDUCK_TOKEN";

/// The complete database declaration for a project.
#[async_trait]
pub trait Databases: Send + Sync {
    async fn for_project(&self, project: &str) -> Result<Vec<DatabaseName>, Error>;
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub enum Operation {
    Capture,
    Restore,
}

/// Open an independent, scoped archive session for one database.
#[async_trait]
pub trait Sessions: Send + Sync {
    async fn open(
        &self,
        database: &DatabaseName,
        scratch: &Path,
        operation: Operation,
    ) -> Result<Box<dyn Database>, Error>;
}

/// Connect archive sessions with the pinned signed MotherDuck extension.
pub struct Native {
    extensions: PathBuf,
    token: Option<String>,
    token_env: String,
    config: BTreeMap<String, String>,
    failures: Option<Arc<BondFailures>>,
}

impl fmt::Debug for Native {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Native")
            .field("extensions", &self.extensions)
            .field("token", &self.token.as_ref().map(|_| "[REDACTED]"))
            .field("token_env", &self.token_env)
            .field("config", &self.config)
            .finish()
    }
}

impl Native {
    pub fn new(extensions: PathBuf, token: String) -> Self {
        Self {
            extensions,
            token: Some(token),
            token_env: DEFAULT_TOKEN_ENV.to_owned(),
            config: BTreeMap::new(),
            failures: None,
        }
    }

    /// Resolve the MotherDuck token lazily from `token_env` (defaults to `MOTHERDUCK_TOKEN`)
    /// when a capture or restore session opens.
    pub fn from_env(extensions: PathBuf, token_env: Option<String>) -> Self {
        Self {
            extensions,
            token: None,
            token_env: token_env
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| DEFAULT_TOKEN_ENV.to_owned()),
            config: BTreeMap::new(),
            failures: None,
        }
    }

    /// Pass arbitrary DuckDB/MotherDuck `config` overrides (`connection_timeout`, `session_name`,
    /// etc.) to every MotherDuck connection opened by this archive session factory.
    pub fn with_config(mut self, config: BTreeMap<String, String>) -> Self {
        self.config.extend(config);
        self
    }

    /// Attach a single DuckDB/MotherDuck connection setting override.
    pub fn with_setting(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.config.insert(key.into(), value.into());
        self
    }

    /// Forward redacted failure telemetry to the underlying MotherDuck connections.
    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }

    /// Return the configured DuckDB/MotherDuck setting overrides.
    pub fn config(&self) -> &BTreeMap<String, String> {
        &self.config
    }

    /// Build the validated `motherduck::Config` for one archive session (including `config`
    /// overrides and token resolution) before opening a connection.
    pub fn build_config(
        &self,
        database: &DatabaseName,
        operation: Operation,
    ) -> Result<Config, Error> {
        let token = self.resolve_token()?;
        let target = (operation == Operation::Capture).then(|| database.clone());
        let config = Config::new(self.extensions.clone(), target, token)
            .and_then(|cfg| cfg.with_config(self.config.clone()))
            .map_err(|_| Error::InvalidInput)?;
        Ok(match &self.failures {
            Some(failures) => config.with_failure_tracking(Arc::clone(failures)),
            None => config,
        })
    }

    fn resolve_token(&self) -> Result<String, Error> {
        if let Some(token) = &self.token {
            if token.is_empty() {
                return Err(Error::InvalidInput);
            }
            return Ok(token.clone());
        }
        std::env::var(&self.token_env)
            .ok()
            .filter(|value| !value.is_empty())
            .ok_or(Error::InvalidInput)
    }
}

#[async_trait]
impl Sessions for Native {
    async fn open(
        &self,
        database: &DatabaseName,
        scratch: &Path,
        operation: Operation,
    ) -> Result<Box<dyn Database>, Error> {
        let config = self.build_config(database, operation)?;
        let connection = config
            .open_in_directory(scratch.to_owned())
            .await
            .map_err(|_| Error::Unavailable)?;
        if operation == Operation::Restore {
            let name = database.as_str().replace('"', "\"\"");
            connection
                .query(&format!("CREATE DATABASE IF NOT EXISTS \"{name}\""), &[])
                .await
                .map_err(|_| Error::Unavailable)?;
            connection
                .query(&format!("USE \"{name}\""), &[])
                .await
                .map_err(|_| Error::Unavailable)?;
        }
        Ok(Box::new(connection))
    }
}

pub struct MotherduckState {
    databases: Arc<dyn Databases>,
    sessions: Arc<dyn Sessions>,
    limit: NonZeroUsize,
}

impl MotherduckState {
    pub fn new(
        databases: Arc<dyn Databases>,
        sessions: Arc<dyn Sessions>,
        limit: NonZeroUsize,
    ) -> Self {
        Self {
            databases,
            sessions,
            limit,
        }
    }

    async fn scoped(&self, project: &str) -> Result<BTreeSet<DatabaseName>, Error> {
        let declared = self.databases.for_project(project).await?;
        let mut scoped = BTreeSet::new();
        for database in declared {
            if !scoped.insert(database) {
                return Err(Error::DuplicatePath);
            }
        }
        Ok(scoped)
    }
}

#[async_trait]
impl ExternalStateProvider for MotherduckState {
    fn kind(&self) -> &str {
        KIND
    }

    async fn capture(&self, input: CaptureInput<'_>) -> Result<ExternalCapture, Error> {
        let databases = self.scoped(input.project_id).await?;
        let mut output = ExternalCapture::default();
        let mut remaining = self.limit.get();
        for database in databases {
            let workspace = files::scratch(Some(input.work_dir)).await?;
            let path = workspace.path().join(database.as_str());
            let driver = self
                .sessions
                .open(&database, workspace.path(), Operation::Capture)
                .await?;
            let sql = format!(
                "EXPORT DATABASE {} (FORMAT PARQUET)",
                files::literal(&path)?
            );
            let result = driver.query(&sql, &[]).await;
            driver.close().await;
            result.map_err(|_| Error::Unavailable)?;
            let (found, bytes) = files::capture(path, remaining).await?;
            remaining -= bytes;
            for (file, content) in found {
                let name = database.as_str();
                let part = part_name(name, &file);
                output.parts.push(Part {
                    path: part.clone(),
                    content,
                    mode: Some(0o600),
                    kind: Some("database".into()),
                    meta: Some(Metadata::from([
                        ("engine".into(), KIND.into()),
                        ("database".into(), name.into()),
                        ("file".into(), file.clone()),
                    ])),
                });
                output.records.push(ExternalRecord {
                    kind: KIND.into(),
                    id: format!("{name}:{file}"),
                    part: Some(part),
                    detail: Some(BTreeMap::from([(
                        "database".into(),
                        Detail::Text(name.into()),
                    )])),
                });
            }
        }
        Ok(output)
    }

    async fn restore(&self, input: ExternalRestore<'_>) -> Result<(), Error> {
        let databases = self.scoped(input.project_id).await?;
        let mut grouped = BTreeMap::<DatabaseName, BTreeMap<String, PathBuf>>::new();
        for record in input.records {
            let Some(Detail::Text(database)) = record
                .detail
                .as_ref()
                .and_then(|detail| detail.get("database"))
            else {
                return Err(Error::InvalidArtifact);
            };
            let name = DatabaseName::new(database).map_err(|_| Error::InvalidArtifact)?;
            if record.kind != KIND || name.as_str() != database || !databases.contains(&name) {
                return Err(Error::InvalidArtifact);
            }
            let (scope, file) = record.id.split_once(':').ok_or(Error::InvalidArtifact)?;
            let part = record.part.as_deref().ok_or(Error::MissingPart)?;
            if scope != database || part != part_name(database, file) {
                return Err(Error::InvalidArtifact);
            }
            files::validate(file)?;
            if grouped
                .entry(name)
                .or_default()
                .insert(file.into(), (input.part_path)(part)?)
                .is_some()
            {
                return Err(Error::DuplicatePath);
            }
        }
        if databases.len() != grouped.len() {
            return Err(Error::MissingPart);
        }

        let mut remaining = self.limit.get();
        let mut plans = Vec::new();
        for (database, parts) in grouped {
            let (workspace, bytes, statements) = files::stage(parts, remaining).await?;
            remaining -= bytes;
            plans.push((database, workspace, statements));
        }
        for (database, workspace, statements) in plans {
            let driver = self
                .sessions
                .open(&database, workspace.path(), Operation::Restore)
                .await?;
            let result = restore::apply(driver.as_ref(), &statements).await;
            driver.close().await;
            result?;
        }
        Ok(())
    }
}

fn part_name(database: &str, file: &str) -> String {
    format!("database/motherduck/{database}/{file}")
}
