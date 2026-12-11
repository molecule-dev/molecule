//! Multi-directory SQL migration runner matching `@molecule/api-bonds-default-express`.

use std::{
    io,
    path::{Path, PathBuf},
    sync::Arc,
};

use molecule_api::{
    bond::Registry,
    database::migration::{
        MIGRATOR, MigrationError, MigrationOptions, MigrationPlan, MigrationSummary, Migrator,
    },
};

/// Multi-directory migration runner applying `*.sql` files in lexical order across
/// `migrations_dir` and any `extra_dirs`. Missing directories count as empty.
#[derive(Clone)]
pub struct DirectoryMigrator {
    bonds: Arc<Registry>,
    directories: Vec<PathBuf>,
    namespace: Option<String>,
}

impl DirectoryMigrator {
    pub fn with_namespace(mut self, namespace: impl Into<String>) -> Self {
        self.namespace = Some(namespace.into());
        self
    }

    pub fn directories(&self) -> &[PathBuf] {
        &self.directories
    }

    /// Execute all `*.sql` files across configured directories against the bonded [`MIGRATOR`].
    pub async fn run(&self) -> Result<MigrationSummary, MigrationError> {
        let migrator = self.bonds.get(MIGRATOR).ok_or_else(|| {
            MigrationError::Directory(io::Error::other(
                "Database migrator not configured. Call set_migrator() first.",
            ))
        })?;
        self.run_with(migrator.as_ref()).await
    }

    /// Execute all `*.sql` files across configured directories against an explicit [`Migrator`].
    pub async fn run_with(
        &self,
        migrator: &dyn Migrator,
    ) -> Result<MigrationSummary, MigrationError> {
        let mut combined = MigrationSummary::default();
        for dir in &self.directories {
            if !dir_exists(dir)? {
                continue;
            }
            let plan = MigrationPlan::load_with_options(
                dir,
                MigrationOptions {
                    namespace: self.namespace.clone(),
                    legacy_directories: None,
                },
            )?;
            if plan.entries().is_empty() {
                continue;
            }
            let summary = migrator.migrate(&plan).await?;
            combined.applied.extend(summary.applied);
            combined.skipped.extend(summary.skipped);
            combined.warnings.extend(summary.warnings);
        }
        Ok(combined)
    }
}

/// Create a multi-directory migration runner (`createMigrator` / `createMigratorPglite`).
///
/// Missing directories are treated as empty, matching the TS contract where `__setup__/` or
/// secondary directories may not exist in every project.
pub fn create_migrator(
    bonds: Arc<Registry>,
    migrations_dir: impl Into<PathBuf>,
    extra_dirs: impl IntoIterator<Item = PathBuf>,
) -> DirectoryMigrator {
    let mut directories = vec![migrations_dir.into()];
    directories.extend(extra_dirs);
    DirectoryMigrator {
        bonds,
        directories,
        namespace: None,
    }
}

fn dir_exists(path: &Path) -> Result<bool, MigrationError> {
    match std::fs::metadata(path) {
        Ok(meta) => Ok(meta.is_dir()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(MigrationError::Directory(err)),
    }
}
