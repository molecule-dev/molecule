//! Typed database migration plans and execution results.

use std::{
    collections::BTreeSet,
    fmt, fs,
    future::Future,
    io,
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
};

use super::{Cell, DatabaseError, Parameter, SqlDialect, Transaction};
use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};
use crate::data_store::Identifier;

pub const MIGRATOR: Category<dyn Migrator> = Category::new("database-migrator");
pub const MIGRATION_LEDGER: &str = "_molecule_migrations";

/// PostgreSQL defaults used in the published Molecule schemas.
#[derive(Clone, Copy)]
pub enum ColumnDefault {
    RandomUuid,
    CurrentTimestamp,
    Integer(i32),
}

pub const UUID_ID: (&str, ColumnDefault) = ("id", ColumnDefault::RandomUuid);
pub const CREATED_AT: (&str, ColumnDefault) = ("createdAt", ColumnDefault::CurrentTimestamp);
pub const UPDATED_AT: (&str, ColumnDefault) = ("updatedAt", ColumnDefault::CurrentTimestamp);

/// Install missing PostgreSQL defaults without replacing defaults already set by the application.
/// Call this inside the resource's schema transaction, after creating its tables.
pub async fn ensure_postgres_defaults(
    transaction: &mut dyn Transaction,
    tables: &[(&str, &[(&str, ColumnDefault)])],
) -> Result<(), DatabaseError> {
    if transaction.sql_dialect() != SqlDialect::Postgres {
        return Ok(());
    }
    for &(table, columns) in tables {
        let table = Identifier::new(table)?.to_string();
        let missing = transaction.query(
            "SELECT attname::text AS name FROM pg_attribute \
             WHERE attrelid = $1::text::regclass AND attnum > 0 AND NOT attisdropped AND NOT atthasdef",
            &[Parameter::Text(&table)],
        ).await?;
        for &(name, default) in columns {
            if missing
                .rows
                .iter()
                .any(|row| matches!(row.get("name"), Some(Cell::Text(field)) if field == name))
            {
                let column = Identifier::new(name)?;
                let expression = match default {
                    ColumnDefault::RandomUuid => "gen_random_uuid()".to_owned(),
                    ColumnDefault::CurrentTimestamp => "now()".to_owned(),
                    ColumnDefault::Integer(value) => value.to_string(),
                };
                let statement =
                    format!("ALTER TABLE {table} ALTER COLUMN {column} SET DEFAULT {expression}");
                transaction.query(&statement, &[]).await?;
            }
        }
    }
    Ok(())
}

pub struct Migration {
    pub file: String,
    pub sql: String,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct MigrationOptions {
    pub namespace: Option<String>,
    /// All other directories that could own an old bare ledger entry.
    /// An empty list confirms that this is the only migration directory.
    pub legacy_directories: Option<Vec<PathBuf>>,
}

/// An ordered snapshot of SQL files and their ledger namespace.
pub struct MigrationPlan {
    namespace: Option<String>,
    entries: Vec<Migration>,
    legacy_conflicts: Option<BTreeSet<String>>,
}

impl MigrationPlan {
    /// Build a namespaced migration plan from SQL shipped with a Rust resource.
    pub fn embedded<'a>(
        namespace: &str,
        scripts: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> Result<Self, MigrationError> {
        validate_namespace(namespace)?;
        let mut files = BTreeSet::new();
        let mut entries = Vec::new();
        for (file, sql) in scripts {
            if file.strip_suffix(".sql").is_none_or(str::is_empty)
                || !file
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
                || !files.insert(file)
            {
                return Err(MigrationError::InvalidFileName);
            }
            entries.push(Migration {
                file: file.to_owned(),
                sql: sql.to_owned(),
            });
        }
        entries.sort_by(|left, right| left.file.cmp(&right.file));
        Ok(Self {
            namespace: Some(namespace.to_owned()),
            entries,
            legacy_conflicts: None,
        })
    }

    pub fn load(directory: &Path, namespace: Option<&str>) -> Result<Self, MigrationError> {
        Self::load_with_options(
            directory,
            MigrationOptions {
                namespace: namespace.map(str::to_owned),
                ..MigrationOptions::default()
            },
        )
    }

    pub fn load_with_options(
        directory: &Path,
        options: MigrationOptions,
    ) -> Result<Self, MigrationError> {
        if let Some(namespace) = options.namespace.as_deref() {
            validate_namespace(namespace)?;
        }
        let mut files = Vec::new();
        for entry in fs::read_dir(directory).map_err(MigrationError::Directory)? {
            let entry = entry.map_err(MigrationError::Directory)?;
            let path = entry.path();
            if path.extension().is_some_and(|extension| extension == "sql")
                && entry
                    .file_type()
                    .map_err(MigrationError::Directory)?
                    .is_file()
            {
                let file = entry
                    .file_name()
                    .into_string()
                    .map_err(|_| MigrationError::InvalidFileName)?;
                files.push((file, path));
            }
        }
        files.sort_by(|left, right| left.0.cmp(&right.0));
        let legacy_conflicts = options
            .legacy_directories
            .map(|directories| {
                let mut conflicts = BTreeSet::new();
                for directory in directories {
                    for (file, _) in &files {
                        if directory
                            .join(file)
                            .try_exists()
                            .map_err(MigrationError::Directory)?
                        {
                            conflicts.insert(file.clone());
                        }
                    }
                }
                Ok::<_, MigrationError>(conflicts)
            })
            .transpose()?;
        let entries = files
            .into_iter()
            .map(|(file, path)| {
                let sql = fs::read_to_string(path).map_err(|source| MigrationError::ReadFile {
                    file: file.clone(),
                    source,
                })?;
                Ok(Migration { file, sql })
            })
            .collect::<Result<_, MigrationError>>()?;
        Ok(Self {
            namespace: options.namespace,
            entries,
            legacy_conflicts,
        })
    }

    pub fn namespace(&self) -> Option<&str> {
        self.namespace.as_deref()
    }

    pub fn entries(&self) -> &[Migration] {
        &self.entries
    }

    /// Returns whether a bare migration row can be attributed to this directory.
    pub fn adopt_legacy(&self, file: &str) -> Result<bool, MigrationError> {
        match &self.legacy_conflicts {
            None if self.namespace.is_none() => Ok(false),
            Some(conflicts) if !conflicts.contains(file) => Ok(true),
            _ => Err(MigrationError::AmbiguousLegacy {
                file: file.to_owned(),
            }),
        }
    }
}

fn validate_namespace(namespace: &str) -> Result<(), MigrationError> {
    if matches!(namespace, "" | "." | "..")
        || !namespace
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
    {
        return Err(MigrationError::InvalidNamespace);
    }
    Ok(())
}

#[derive(Debug)]
pub enum MigrationError {
    Directory(io::Error),
    InvalidNamespace,
    InvalidFileName,
    ReadFile {
        file: String,
        source: io::Error,
    },
    AmbiguousLegacy {
        file: String,
    },
    InvalidTransaction {
        file: String,
    },
    UnsupportedSql {
        file: String,
        feature: super::sql_compatibility::SqlFeature,
        description: &'static str,
    },
    ChangedInProgress {
        file: String,
    },
    InterruptedStatement {
        file: String,
        statement: usize,
    },
    Database(DatabaseError),
    WriteFile {
        file: String,
        source: DatabaseError,
    },
    MultipleFiles(Vec<MigrationError>),
}

impl fmt::Display for MigrationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Directory(_) => formatter.write_str("Could not read the SQL migration directory"),
            Self::InvalidNamespace => formatter.write_str("Invalid migration namespace"),
            Self::InvalidFileName => formatter.write_str("Invalid SQL migration file name"),
            Self::ReadFile { file, .. } => write!(formatter, "Could not read migration {file}"),
            Self::AmbiguousLegacy { file } => write!(
                formatter,
                "Ambiguous legacy migration {file}. Confirm its source directory before retrying."
            ),
            Self::InvalidTransaction { file } => write!(
                formatter,
                "Invalid transaction boundary in migration {file}"
            ),
            Self::UnsupportedSql {
                file, description, ..
            } => {
                write!(formatter, "Cannot apply {description} in migration {file}")
            }
            Self::ChangedInProgress { file } => {
                write!(
                    formatter,
                    "Migration {file} changed while it was in progress"
                )
            }
            Self::InterruptedStatement { file, statement } => write!(
                formatter,
                "Check the outcome of statement {statement} before retrying migration {file}"
            ),
            Self::Database(source) => source.fmt(formatter),
            Self::WriteFile { file, source } => write!(
                formatter,
                "Could not apply migration {file} ({:?})",
                source.kind()
            ),
            Self::MultipleFiles(failures) => {
                write!(formatter, "{} SQL migrations failed", failures.len())?;
                for failure in failures {
                    write!(formatter, "\n  - {failure}")?;
                }
                Ok(())
            }
        }
    }
}

impl std::error::Error for MigrationError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Directory(source) | Self::ReadFile { source, .. } => Some(source),
            Self::Database(source) | Self::WriteFile { source, .. } => Some(source),
            _ => None,
        }
    }
}

#[derive(Debug, Default, Eq, PartialEq)]
pub struct MigrationSummary {
    pub applied: Vec<String>,
    pub skipped: Vec<String>,
    pub warnings: Vec<MigrationWarning>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct MigrationWarning {
    pub file: String,
    pub table: String,
    pub column: String,
    pub reason: MigrationWarningKind,
}

#[derive(Debug, Eq, PartialEq)]
pub enum MigrationWarningKind {
    OwnedBy { file: String },
    RequiresExplicitAlter,
}

pub type MigrationFuture<'a> =
    Pin<Box<dyn Future<Output = Result<MigrationSummary, MigrationError>> + Send + 'a>>;

pub trait Migrator: Send + Sync {
    fn migrate<'a>(&'a self, plan: &'a MigrationPlan) -> MigrationFuture<'a>;
}

/// Error returned when a required database migrator bond is missing.
#[derive(Debug)]
pub struct MigratorNotConfigured {
    cause: MissingBond,
}

impl MigratorNotConfigured {
    pub fn cause(&self) -> &MissingBond {
        &self.cause
    }
}

impl fmt::Display for MigratorNotConfigured {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Database migrator not configured. Call setMigrator() first.")
    }
}

impl std::error::Error for MigratorNotConfigured {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.cause)
    }
}

/// Register the application's bonded database migrator.
pub fn set_migrator(registry: &Registry, migrator: Arc<dyn Migrator>) -> Result<(), AlreadyBonded> {
    registry.register(MIGRATOR, migrator).map(|_| ())
}

/// Retrieve the application's bonded database migrator.
pub fn get_migrator(registry: &Registry) -> Result<Arc<dyn Migrator>, MigratorNotConfigured> {
    registry
        .require(MIGRATOR)
        .map_err(|cause| MigratorNotConfigured { cause })
}

/// Return whether a database migrator is currently bonded.
pub fn has_migrator(registry: &Registry) -> bool {
    registry.is_bonded(MIGRATOR)
}

/// Load a migration plan from `directory` and run it through the bonded migrator.
pub async fn run_migrations(
    registry: &Registry,
    directory: &Path,
    options: MigrationOptions,
) -> Result<MigrationSummary, MigrationError> {
    let migrator = registry.get(MIGRATOR).ok_or_else(|| {
        MigrationError::Directory(io::Error::other(
            "Database migrator not configured. Call setMigrator() first.",
        ))
    })?;
    let plan = MigrationPlan::load_with_options(directory, options)?;
    migrator.migrate(&plan).await
}

/// Scoped accessor for database migrator bonds in one application registry.
pub struct MigratorClient<'a>(&'a Registry);

impl<'a> MigratorClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(MIGRATOR);
        Self(registry)
    }

    pub fn set_migrator(&self, migrator: Arc<dyn Migrator>) -> Result<(), AlreadyBonded> {
        set_migrator(self.0, migrator)
    }

    pub fn get_migrator(&self) -> Result<Arc<dyn Migrator>, MigratorNotConfigured> {
        get_migrator(self.0)
    }

    pub fn has_migrator(&self) -> bool {
        has_migrator(self.0)
    }

    pub async fn run_migrations(
        &self,
        directory: &Path,
        options: MigrationOptions,
    ) -> Result<MigrationSummary, MigrationError> {
        run_migrations(self.0, directory, options).await
    }
}
