//! DuckDB migration runner matching `@molecule/api-database-duckdb`'s ledger and DDL translation.

use std::{collections::BTreeSet, sync::Arc};

use molecule_api::database::{
    Cell, Database, DatabaseError, Parameter,
    migration::{
        MIGRATION_LEDGER, MigrationError, MigrationFuture, MigrationPlan, MigrationSummary,
        Migrator,
    },
    sql_compatibility::SqlFeature,
};

use crate::{
    DuckDb,
    dialect::{TranslateError, mask_sql, split_sql_statements, translate_ddl_to_duckdb},
};

/// Returns `true` when an error message is DuckDB's catalog already-exists idempotency diagnosis.
pub fn is_idempotency_error(message: &str) -> bool {
    let Some(rest) = strip_ascii_prefix(message, "Catalog Error: ") else {
        return false;
    };
    let Some(pos) = find_ascii_ci(rest, " with name \"") else {
        return false;
    };
    let object_kind = &rest[..pos];
    if object_kind.is_empty()
        || !object_kind
            .bytes()
            .all(|byte| byte.is_ascii_alphabetic() || byte == b' ')
    {
        return false;
    }
    let after_open = &rest[pos + " with name \"".len()..];
    let Some(close_quote) = after_open.find('"') else {
        return false;
    };
    let name = &after_open[..close_quote];
    if name.is_empty() || name.contains('\n') {
        return false;
    }
    let tail = &after_open[close_quote + 1..];
    let Some(after_exists) = strip_ascii_prefix(tail, " already exists!") else {
        return false;
    };
    after_exists.is_empty()
        || after_exists.starts_with(" — in: ")
        || after_exists.starts_with('\n')
        || after_exists.starts_with("\r\n")
}

/// Applies ordered SQL migrations transactionally against a DuckDB pool with PostgreSQL DDL
/// translation and `_molecule_migrations` ledger tracking.
pub struct DuckDbMigrator {
    database: Arc<DuckDb>,
}

impl DuckDbMigrator {
    pub fn new(database: Arc<DuckDb>) -> Self {
        Self { database }
    }
}

impl Migrator for DuckDbMigrator {
    fn migrate<'a>(&'a self, plan: &'a MigrationPlan) -> MigrationFuture<'a> {
        Box::pin(async move {
            let mut summary = MigrationSummary::default();
            if plan.entries().is_empty() {
                return Ok(summary);
            }

            let ledger_ddl = format!(
                "CREATE TABLE IF NOT EXISTS \"{MIGRATION_LEDGER}\" (\"file\" VARCHAR PRIMARY KEY, \"applied_at\" TIMESTAMPTZ NOT NULL DEFAULT now(), \"namespace\" VARCHAR)"
            );
            self.database
                .query(&ledger_ddl, &[])
                .await
                .map_err(MigrationError::Database)?;

            let ledger_rows = self
                .database
                .query(&format!("SELECT \"file\" FROM \"{MIGRATION_LEDGER}\""), &[])
                .await
                .map_err(MigrationError::Database)?;
            let mut applied = BTreeSet::new();
            for row in ledger_rows.rows {
                if let Some(Cell::Text(file)) = row.get("file") {
                    applied.insert(file.clone());
                }
            }

            let namespace = plan.namespace().unwrap_or("");
            let mut failures: Vec<MigrationError> = Vec::new();

            for entry in plan.entries() {
                let key = if namespace.is_empty() {
                    entry.file.clone()
                } else {
                    format!("{namespace}/{}", entry.file)
                };

                let translated = match translate_ddl_to_duckdb(&entry.sql, Some(&entry.file)) {
                    Ok(sql) => sql,
                    Err(TranslateError::UnsupportedFeature(err)) => {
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
                        failures.push(MigrationError::WriteFile {
                            file: entry.file.clone(),
                            source: DatabaseError::new(
                                molecule_api::database::ErrorKind::Query,
                                None,
                                None,
                            ),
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
                    failures.push(MigrationError::InvalidTransaction {
                        file: entry.file.clone(),
                    });
                    continue;
                }

                let mut tx = match self.database.begin().await {
                    Ok(tx) => tx,
                    Err(error) => {
                        failures.push(MigrationError::WriteFile {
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
                            failures.push(MigrationError::WriteFile {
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
                            failures.push(MigrationError::WriteFile {
                                file: entry.file.clone(),
                                source: err,
                            });
                        }
                    }
                }
            }

            if failures.len() == 1 {
                return Err(failures.pop().expect("one failure"));
            }
            if !failures.is_empty() {
                return Err(MigrationError::MultipleFiles(failures));
            }
            Ok(summary)
        })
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

fn strip_ascii_prefix<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    if text.len() >= prefix.len() && text[..prefix.len()].eq_ignore_ascii_case(prefix) {
        Some(&text[prefix.len()..])
    } else {
        None
    }
}

fn find_ascii_ci(haystack: &str, needle: &str) -> Option<usize> {
    haystack
        .as_bytes()
        .windows(needle.len())
        .position(|window| window.eq_ignore_ascii_case(needle.as_bytes()))
}
