//! Typed database migration plans and execution results.

use std::{fmt, fs, future::Future, io, path::Path, pin::Pin};

use super::DatabaseError;
use crate::bond::Category;

pub const MIGRATOR: Category<dyn Migrator> = Category::new("database-migrator");
pub const MIGRATION_LEDGER: &str = "_molecule_migrations";

pub struct Migration {
    pub file: String,
    pub sql: String,
}

/// An ordered snapshot of SQL files and their ledger namespace.
pub struct MigrationPlan {
    namespace: Option<String>,
    entries: Vec<Migration>,
}

impl MigrationPlan {
    pub fn load(directory: &Path, namespace: Option<&str>) -> Result<Self, MigrationError> {
        if namespace.is_some_and(|namespace| {
            namespace.is_empty()
                || namespace == "."
                || namespace == ".."
                || !namespace
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
        }) {
            return Err(MigrationError::InvalidNamespace);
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
            namespace: namespace.map(str::to_owned),
            entries,
        })
    }

    pub fn namespace(&self) -> Option<&str> {
        self.namespace.as_deref()
    }

    pub fn entries(&self) -> &[Migration] {
        &self.entries
    }
}

#[derive(Debug)]
pub enum MigrationError {
    Directory(io::Error),
    InvalidNamespace,
    InvalidFileName,
    ReadFile { file: String, source: io::Error },
    InvalidTransaction { file: String },
    Database(DatabaseError),
    WriteFile { file: String, source: DatabaseError },
}

impl fmt::Display for MigrationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Directory(_) => formatter.write_str("Could not read the SQL migration directory"),
            Self::InvalidNamespace => formatter.write_str("Invalid migration namespace"),
            Self::InvalidFileName => formatter.write_str("Migration file names must be UTF-8"),
            Self::ReadFile { file, .. } => write!(formatter, "Could not read migration {file}"),
            Self::InvalidTransaction { file } => write!(
                formatter,
                "Invalid transaction boundary in migration {file}"
            ),
            Self::Database(source) => source.fmt(formatter),
            Self::WriteFile { file, source } => write!(
                formatter,
                "Could not apply migration {file} ({:?})",
                source.kind()
            ),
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
}

pub type MigrationFuture<'a> =
    Pin<Box<dyn Future<Output = Result<MigrationSummary, MigrationError>> + Send + 'a>>;

pub trait Migrator: Send + Sync {
    fn migrate<'a>(&'a self, plan: &'a MigrationPlan) -> MigrationFuture<'a>;
}
