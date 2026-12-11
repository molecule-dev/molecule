//! MotherDuck migration runner applying PostgreSQL-dialect DDL translation and
//! `_molecule_migrations` ledger tracking over any MotherDuck / DuckDB [`Database`] pool.

use std::{collections::BTreeSet, sync::Arc};

use molecule_api::{
    analytics::{BondFailure, BondFailures},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter,
        migration::{
            MIGRATION_LEDGER, MigrationError, MigrationFuture, MigrationPlan, MigrationSummary,
            Migrator,
        },
        sql_compatibility::SqlFeature,
    },
};
use molecule_api_database_duckdb::{
    TranslateError, is_idempotency_error, mask_sql, split_sql_statements, translate_ddl_to_duckdb,
};

/// Applies ordered SQL migrations transactionally against a MotherDuck pool with PostgreSQL DDL
/// translation, `_molecule_migrations` ledger tracking, and optional [`BondFailures`] reporting.
pub struct MotherduckMigrator {
    database: Arc<dyn Database>,
    failures: Option<Arc<BondFailures>>,
}

impl MotherduckMigrator {
    pub fn new(database: Arc<dyn Database>) -> Self {
        Self {
            database,
            failures: None,
        }
    }

    /// Attach redacted failure telemetry under bond `"database-motherduck"` / operation `"migrate"`.
    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }
}

impl Migrator for MotherduckMigrator {
    fn migrate<'a>(&'a self, plan: &'a MigrationPlan) -> MigrationFuture<'a> {
        Box::pin(run_migrations(
            self.database.as_ref(),
            self.failures.as_deref(),
            plan,
        ))
    }
}

pub(crate) async fn run_migrations(
    database: &dyn Database,
    failures: Option<&BondFailures>,
    plan: &MigrationPlan,
) -> Result<MigrationSummary, MigrationError> {
    let mut summary = MigrationSummary::default();
    if plan.entries().is_empty() {
        return Ok(summary);
    }

    let ledger_ddl = format!(
        "CREATE TABLE IF NOT EXISTS \"{MIGRATION_LEDGER}\" (\"file\" VARCHAR PRIMARY KEY, \"applied_at\" TIMESTAMPTZ NOT NULL DEFAULT now(), \"namespace\" VARCHAR)"
    );
    database.query(&ledger_ddl, &[]).await.map_err(|err| {
        track_migration_failure(failures, error_kind_label(err.kind()));
        MigrationError::Database(err)
    })?;

    let ledger_rows = database
        .query(&format!("SELECT \"file\" FROM \"{MIGRATION_LEDGER}\""), &[])
        .await
        .map_err(|err| {
            track_migration_failure(failures, error_kind_label(err.kind()));
            MigrationError::Database(err)
        })?;
    let mut applied = BTreeSet::new();
    for row in ledger_rows.rows {
        if let Some(Cell::Text(file)) = row.get("file") {
            applied.insert(file.clone());
        }
    }

    let namespace = plan.namespace().unwrap_or("");
    let mut file_failures: Vec<MigrationError> = Vec::new();

    for entry in plan.entries() {
        let key = if namespace.is_empty() {
            entry.file.clone()
        } else {
            format!("{namespace}/{}", entry.file)
        };

        let translated = match translate_ddl_to_duckdb(&entry.sql, Some(&entry.file)) {
            Ok(sql) => sql,
            Err(TranslateError::UnsupportedFeature(err)) => {
                track_migration_failure(failures, "UnsupportedSqlFeature");
                return Err(MigrationError::UnsupportedSql {
                    file: entry.file.clone(),
                    feature: err.feature(),
                    description: match err.feature() {
                        SqlFeature::FkReferentialAction => "foreign-key referential action",
                        SqlFeature::PartialIndex => "partial index",
                        SqlFeature::UniquePartialIndex => "unique partial index",
                    },
                });
            }
            Err(TranslateError::UnsupportedIndexOptions(_)) => {
                track_migration_failure(failures, "Query");
                file_failures.push(MigrationError::WriteFile {
                    file: entry.file.clone(),
                    source: DatabaseError::new(ErrorKind::Query, None, None),
                });
                continue;
            }
        };

        if applied.contains(&key) {
            summary.skipped.push(entry.file.clone());
            continue;
        }

        let mut statements: Vec<(String, String)> = split_sql_statements(&translated)
            .into_iter()
            .map(|stmt| {
                let command = mask_sql(&stmt.text)
                    .trim_end()
                    .trim_end_matches(';')
                    .trim()
                    .to_owned();
                (stmt.text, command)
            })
            .filter(|(_, command)| !command.is_empty())
            .collect();

        if statements.len() >= 2
            && is_outer_begin(&statements[0].1)
            && is_outer_commit(&statements[statements.len() - 1].1)
        {
            statements.remove(0);
            statements.pop();
        }

        if statements
            .iter()
            .any(|(_, command)| is_transaction_control(command))
        {
            track_migration_failure(failures, "InvalidTransaction");
            file_failures.push(MigrationError::InvalidTransaction {
                file: entry.file.clone(),
            });
            continue;
        }

        let mut tx = match database.begin().await {
            Ok(tx) => tx,
            Err(error) => {
                track_migration_failure(failures, error_kind_label(error.kind()));
                file_failures.push(MigrationError::WriteFile {
                    file: entry.file.clone(),
                    source: error,
                });
                continue;
            }
        };

        let mut file_error: Option<DatabaseError> = None;
        for (stmt_sql, _) in &statements {
            if let Err(err) = tx.query(stmt_sql, &[]).await {
                file_error = Some(err);
                break;
            }
        }
        if file_error.is_none() {
            let insert_sql = format!(
                "INSERT INTO \"{MIGRATION_LEDGER}\" (\"file\", \"namespace\") VALUES ($1, $2)"
            );
            if let Err(err) = tx
                .query(
                    &insert_sql,
                    &[Parameter::Text(&key), Parameter::Text(namespace)],
                )
                .await
            {
                file_error = Some(err);
            }
        }

        match file_error {
            None => match tx.commit().await {
                Ok(()) => {
                    applied.insert(key);
                    summary.applied.push(entry.file.clone());
                }
                Err(err) => {
                    track_migration_failure(failures, error_kind_label(err.kind()));
                    file_failures.push(MigrationError::WriteFile {
                        file: entry.file.clone(),
                        source: err,
                    });
                }
            },
            Some(err) => {
                let _ = tx.rollback().await;
                let is_idempotent = std::error::Error::source(&err)
                    .map(|source| is_idempotency_error(&source.to_string()))
                    .unwrap_or(false);
                if !is_idempotent {
                    track_migration_failure(failures, error_kind_label(err.kind()));
                    file_failures.push(MigrationError::WriteFile {
                        file: entry.file.clone(),
                        source: err,
                    });
                }
            }
        }
    }

    if file_failures.len() == 1 {
        return Err(file_failures.pop().expect("one failure"));
    }
    if !file_failures.is_empty() {
        return Err(MigrationError::MultipleFiles(file_failures));
    }
    Ok(summary)
}

fn track_migration_failure(failures: Option<&BondFailures>, error_name: &'static str) {
    if let Some(collector) = failures {
        collector.track(BondFailure {
            bond: "database-motherduck",
            operation: "migrate",
            error_name,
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

fn is_outer_begin(command: &str) -> bool {
    let words: Vec<&str> = command.split_whitespace().collect();
    match words.as_slice() {
        [a] if a.eq_ignore_ascii_case("BEGIN") => true,
        [a, b]
            if a.eq_ignore_ascii_case("BEGIN")
                && (b.eq_ignore_ascii_case("WORK") || b.eq_ignore_ascii_case("TRANSACTION")) =>
        {
            true
        }
        [a, b] if a.eq_ignore_ascii_case("START") && b.eq_ignore_ascii_case("TRANSACTION") => true,
        _ => false,
    }
}

fn is_outer_commit(command: &str) -> bool {
    let words: Vec<&str> = command.split_whitespace().collect();
    match words.as_slice() {
        [a] if a.eq_ignore_ascii_case("COMMIT") || a.eq_ignore_ascii_case("END") => true,
        [a, b]
            if (a.eq_ignore_ascii_case("COMMIT") || a.eq_ignore_ascii_case("END"))
                && (b.eq_ignore_ascii_case("WORK") || b.eq_ignore_ascii_case("TRANSACTION")) =>
        {
            true
        }
        _ => false,
    }
}

fn is_transaction_control(command: &str) -> bool {
    let mut words = command.split_whitespace();
    let Some(first) = words.next() else {
        return false;
    };
    if first.eq_ignore_ascii_case("BEGIN")
        || first.eq_ignore_ascii_case("END")
        || first.eq_ignore_ascii_case("COMMIT")
        || first.eq_ignore_ascii_case("ROLLBACK")
        || first.eq_ignore_ascii_case("ABORT")
    {
        return true;
    }
    first.eq_ignore_ascii_case("START")
        && words
            .next()
            .is_some_and(|second| second.eq_ignore_ascii_case("TRANSACTION"))
}
