use chrono::{SecondsFormat, Utc};
use molecule_api::database::{
    DatabaseError, ErrorKind,
    migration::{MigrationError, MigrationFuture, MigrationPlan, MigrationSummary, Migrator},
};
use sha2::{Digest, Sha256};
use sqlx::{Connection, Executor, MySqlConnection};

use super::{
    Mysql, Operation, error_number,
    schema::{ConditionalDdl, Statement, translate},
};
use crate::migrations::{Dialect, transaction_body};

const LEDGER: &str = r#"CREATE TABLE IF NOT EXISTS `_molecule_migrations` (
    `file` VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY,
    `namespace` VARCHAR(255),
    `applied_at` VARCHAR(40) NOT NULL
)"#;
const PROGRESS: &str = r#"CREATE TABLE IF NOT EXISTS `_molecule_migration_progress` (
    `file` VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY,
    `digest` BINARY(32) NOT NULL,
    `next_statement` BIGINT UNSIGNED NOT NULL DEFAULT 0,
    `in_flight` BOOLEAN NOT NULL DEFAULT FALSE
)"#;
const LOCK: &str =
    "SELECT GET_LOCK(CONCAT('molecule-migrations:', LEFT(SHA2(DATABASE(), 256), 40)), 30)";

impl Migrator for Mysql {
    fn migrate<'a>(&'a self, plan: &'a MigrationPlan) -> MigrationFuture<'a> {
        Box::pin(async move {
            let mut failures = Self::migration_issues(plan)
                .into_iter()
                .map(|issue| MigrationError::UnsupportedSql {
                    file: issue.file,
                    feature: issue.restriction.feature(),
                    description: issue.restriction.description(),
                })
                .collect::<Vec<_>>();
            let keys = plan
                .entries()
                .iter()
                .map(|migration| {
                    plan.namespace().map_or_else(
                        || migration.file.clone(),
                        |name| format!("{name}/{}", migration.file),
                    )
                })
                .collect::<Vec<_>>();
            let bodies = plan
                .entries()
                .iter()
                .zip(&keys)
                .map(|(migration, key)| {
                    transaction_body(&migration.sql, Dialect::Postgres).or_else(|| {
                        failures.push(MigrationError::InvalidTransaction { file: key.clone() });
                        None
                    })
                })
                .collect::<Vec<_>>();
            match failures.len() {
                0 => {}
                1 => return Err(failures.pop().expect("one failed migration")),
                _ => return Err(MigrationError::MultipleFiles(failures)),
            }
            let mut summary = MigrationSummary::default();
            if keys.is_empty() {
                return Ok(summary);
            }

            let connection_failure =
                |error| MigrationError::Database(self.reporter.driver(Operation::Migrate, error));
            let mut connection = self.pool.acquire().await.map_err(connection_failure)?;
            // A cancelled future must release the server lock and discard migration session state.
            connection.close_on_drop();
            let locked = sqlx::query_scalar::<_, Option<i64>>(LOCK)
                .fetch_one(&mut *connection)
                .await
                .map_err(connection_failure)?;
            if locked != Some(1) {
                return Err(MigrationError::Database(DatabaseError::new(
                    ErrorKind::Connection,
                    None,
                    Some(Box::new(std::io::Error::other(
                        "Could not lock the selected MySQL migration database",
                    ))),
                )));
            }
            prepare_session(&mut connection)
                .await
                .map_err(connection_failure)?;

            let mut run_failures = Vec::new();
            for ((migration, key), sql) in plan.entries().iter().zip(&keys).zip(bodies) {
                let fail = |error| MigrationError::WriteFile {
                    file: key.clone(),
                    source: self.reporter.driver(Operation::Migrate, error),
                };
                match migrate_file(
                    &mut connection,
                    plan,
                    &migration.file,
                    key,
                    sql.expect("all migration boundaries verified"),
                    fail,
                )
                .await
                {
                    Ok(true) => summary.applied.push(key.clone()),
                    Ok(false) => summary.skipped.push(key.clone()),
                    Err(error) => run_failures.push(error),
                }
            }
            match run_failures.len() {
                0 => Ok(summary),
                1 => Err(run_failures.pop().expect("one failed migration")),
                _ => Err(MigrationError::MultipleFiles(run_failures)),
            }
        })
    }
}

async fn prepare_session(connection: &mut MySqlConnection) -> Result<(), sqlx::Error> {
    for statement in [
        "SET SESSION sql_mode = CONCAT_WS(',', @@SESSION.sql_mode, 'ANSI_QUOTES', 'NO_BACKSLASH_ESCAPES')",
        LEDGER,
        PROGRESS,
    ] {
        connection.execute(statement).await?;
    }
    let namespace: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = '_molecule_migrations' AND column_name = 'namespace'",
    ).fetch_one(&mut *connection).await?;
    if namespace == 0 {
        connection
            .execute("ALTER TABLE `_molecule_migrations` ADD COLUMN `namespace` VARCHAR(255)")
            .await?;
    }
    Ok(())
}

async fn migrate_file(
    connection: &mut MySqlConnection,
    plan: &MigrationPlan,
    file: &str,
    key: &str,
    sql: &str,
    fail: impl Fn(sqlx::Error) -> MigrationError,
) -> Result<bool, MigrationError> {
    const RECORDED_NAMESPACE: &str =
        "SELECT `namespace` FROM `_molecule_migrations` WHERE `file` = ?";
    let recorded: Option<Option<String>> = sqlx::query_scalar(RECORDED_NAMESPACE)
        .bind(key)
        .fetch_optional(&mut *connection)
        .await
        .map_err(&fail)?;
    let bare = if recorded.is_none() && file != key {
        sqlx::query_scalar::<_, Option<String>>(RECORDED_NAMESPACE)
            .bind(file)
            .fetch_optional(&mut *connection)
            .await
            .map_err(&fail)?
    } else {
        None
    };
    let legacy = matches!(bare, Some(None)) || file == key && matches!(recorded, Some(None));
    if legacy && plan.adopt_legacy(file)? {
        sqlx::query("UPDATE `_molecule_migrations` SET `file` = ?, `namespace` = ? WHERE `file` = ? AND `namespace` IS NULL")
            .bind(key).bind(plan.namespace().unwrap_or_default()).bind(file)
            .execute(&mut *connection).await.map_err(&fail)?;
    }
    if recorded.is_some() || legacy {
        return Ok(false);
    }

    let statements = translate(sql);
    let digest = Sha256::digest(sql.as_bytes());
    let progress: Option<(Vec<u8>, u64, bool)> = sqlx::query_as(
        "SELECT `digest`, `next_statement`, `in_flight` FROM `_molecule_migration_progress` WHERE `file` = ?",
    ).bind(key).fetch_optional(&mut *connection).await.map_err(&fail)?;
    let (next, in_flight) = if let Some((recorded_digest, next, in_flight)) = progress {
        if recorded_digest != digest.as_slice() || next as usize > statements.len() {
            return Err(MigrationError::ChangedInProgress {
                file: key.to_owned(),
            });
        }
        (next, in_flight)
    } else {
        sqlx::query("INSERT INTO `_molecule_migration_progress` (`file`, `digest`) VALUES (?, ?)")
            .bind(key)
            .bind(digest.as_slice())
            .execute(&mut *connection)
            .await
            .map_err(&fail)?;
        (0, false)
    };

    for (index, statement) in statements.iter().enumerate().skip(next as usize) {
        if index == next as usize && in_flight && statement.conditional.is_none() {
            return Err(MigrationError::InterruptedStatement {
                file: key.to_owned(),
                statement: index + 1,
            });
        }
        apply_statement(connection, key, index, statement, &fail).await?;
    }

    let mut transaction = connection.begin().await.map_err(&fail)?;
    sqlx::query(
        "INSERT INTO `_molecule_migrations` (`file`, `namespace`, `applied_at`) VALUES (?, ?, ?)",
    )
    .bind(key)
    .bind(plan.namespace().unwrap_or_default())
    .bind(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true))
    .execute(&mut *transaction)
    .await
    .map_err(&fail)?;
    sqlx::query("DELETE FROM `_molecule_migration_progress` WHERE `file` = ?")
        .bind(key)
        .execute(&mut *transaction)
        .await
        .map_err(&fail)?;
    transaction.commit().await.map_err(&fail)?;
    Ok(true)
}

async fn apply_statement(
    connection: &mut MySqlConnection,
    key: &str,
    index: usize,
    statement: &Statement,
    fail: impl Fn(sqlx::Error) -> MigrationError,
) -> Result<(), MigrationError> {
    sqlx::query("UPDATE `_molecule_migration_progress` SET `in_flight` = TRUE WHERE `file` = ?")
        .bind(key)
        .execute(&mut *connection)
        .await
        .map_err(&fail)?;
    // Disable FK checks only around DDL statements so out-of-order cross-table
    // FKs can be created without silencing FK enforcement on DML migrations.
    let disable_fk = is_ddl_statement(&statement.sql);
    if disable_fk {
        connection
            .execute("SET SESSION foreign_key_checks = 0")
            .await
            .map_err(&fail)?;
    }
    let exec_result = connection.execute(sqlx::raw_sql(&statement.sql)).await;
    if disable_fk {
        let _ = connection
            .execute("SET SESSION foreign_key_checks = 1")
            .await;
    }
    if let Err(error) = exec_result {
        let native = error_number(&error);
        let already_exists = matches!(
            (statement.conditional, native),
            (Some(ConditionalDdl::Column), Some(1060)) | (Some(ConditionalDdl::Index), Some(1061))
        );
        if !already_exists {
            if native.is_some() {
                sqlx::query("UPDATE `_molecule_migration_progress` SET `in_flight` = FALSE WHERE `file` = ?")
                    .bind(key).execute(&mut *connection).await.map_err(&fail)?;
            }
            return Err(fail(error));
        }
    }
    sqlx::query("UPDATE `_molecule_migration_progress` SET `in_flight` = FALSE, `next_statement` = ? WHERE `file` = ?")
        .bind((index + 1) as u64).bind(key).execute(&mut *connection).await.map_err(fail)?;
    Ok(())
}

fn is_ddl_statement(sql: &str) -> bool {
    let mut rest = sql;
    loop {
        rest = rest.trim_start();
        if let Some(after_dash) = rest.strip_prefix("--") {
            rest = after_dash
                .find('\n')
                .map_or("", |newline| &after_dash[newline + 1..]);
        } else if let Some(after_block) = rest.strip_prefix("/*") {
            rest = after_block
                .find("*/")
                .map_or("", |end| &after_block[end + 2..]);
        } else {
            break;
        }
    }
    let keyword = rest.split_whitespace().next().unwrap_or_default();
    keyword.eq_ignore_ascii_case("CREATE")
        || keyword.eq_ignore_ascii_case("ALTER")
        || keyword.eq_ignore_ascii_case("DROP")
        || keyword.eq_ignore_ascii_case("RENAME")
        || keyword.eq_ignore_ascii_case("TRUNCATE")
}

#[cfg(test)]
mod tests {
    use super::is_ddl_statement;

    #[test]
    fn ddl_classifier_distinguishes_ddl_from_dml_through_leading_comments() {
        assert!(is_ddl_statement("CREATE TABLE foo (id INT)"));
        assert!(is_ddl_statement(
            "  -- comment\n  alter table foo add col int"
        ));
        assert!(is_ddl_statement("/* header */\nDROP TABLE IF EXISTS foo"));
        assert!(!is_ddl_statement("INSERT INTO foo VALUES (1)"));
        assert!(!is_ddl_statement("-- seed\nUPDATE foo SET x = 1"));
        assert!(!is_ddl_statement("DELETE FROM foo WHERE id = 1"));
    }
}
