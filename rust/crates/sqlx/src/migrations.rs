use std::ops::Range;

mod sqlite;
pub(crate) use self::sqlite::{
    TableOwnership, apply as apply_sqlite, reconcile as reconcile_sqlite,
};

pub(crate) const POSTGRES_LEDGER: &str = r#"
    SELECT pg_advisory_xact_lock(hashtextextended('_molecule_migrations', 0));
    CREATE TABLE IF NOT EXISTS "_molecule_migrations" (
        "file" TEXT PRIMARY KEY NOT NULL,
        "applied_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "namespace" TEXT
    );
    ALTER TABLE "_molecule_migrations" ADD COLUMN IF NOT EXISTS "namespace" TEXT
"#;
pub(crate) const SQLITE_LEDGER: &str = r#"
    CREATE TABLE IF NOT EXISTS "_molecule_migrations" (
        "file" TEXT PRIMARY KEY NOT NULL,
        "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "namespace" TEXT
    )
"#;

#[derive(Clone, Copy, Eq, PartialEq)]
pub(crate) enum Dialect {
    Postgres,
    Sqlite,
}

pub(crate) async fn apply_postgres(
    connection: &mut sqlx::PgConnection,
    sql: &str,
) -> Result<(), sqlx::Error> {
    sqlx::Executor::execute(connection, sqlx::raw_sql(sql)).await?;
    Ok(())
}

macro_rules! implement_migrator {
    ($provider:ident, $begin:literal, $setup:path, $dialect:ident, $clock:literal, $apply:path
     $(, $ownership:path, $reconcile:path)?) => {
        impl molecule_api::database::migration::Migrator for $provider {
            fn migrate<'a>(
                &'a self,
                plan: &'a molecule_api::database::migration::MigrationPlan,
            ) -> molecule_api::database::migration::MigrationFuture<'a> {
                use crate::migrations::{Dialect, transaction_body};
                use molecule_api::database::migration::{MigrationError, MigrationSummary};
                Box::pin(async move {
                    const RECORDED_NAMESPACE: &str =
                        r#"SELECT "namespace" FROM "_molecule_migrations" WHERE "file" = $1"#;
                    const RECORD: &str = concat!(
                        r#"INSERT INTO "_molecule_migrations" ("file", "namespace", "applied_at") VALUES ($1, $2, "#,
                        $clock,
                        ")"
                    );
                    let mut summary = MigrationSummary::default();
                    let mut failures = Vec::new();
                    $(let ownership = $ownership(plan);)?
                    for migration in plan.entries() {
                        let key = plan.namespace().map_or_else(
                            || migration.file.clone(),
                            |namespace| format!("{namespace}/{}", migration.file),
                        );
                        let fail = |error| MigrationError::WriteFile {
                            file: key.clone(),
                            source: self.reporter.driver(Operation::Migrate, error),
                        };
                        let mut transaction = self.pool.begin_with($begin).await.map_err(fail)?;
                        sqlx::Executor::execute(&mut *transaction, sqlx::raw_sql($setup))
                            .await
                            .map_err(fail)?;
                        if Dialect::$dialect == Dialect::Sqlite {
                            let columns: i64 = sqlx::query_scalar(
                                "SELECT COUNT(*) FROM pragma_table_info('_molecule_migrations') \
                                 WHERE name = 'namespace'",
                            )
                            .fetch_one(&mut *transaction)
                            .await
                            .map_err(fail)?;
                            if columns == 0 {
                                sqlx::query(
                                    r#"ALTER TABLE "_molecule_migrations" ADD COLUMN "namespace" TEXT"#,
                                )
                                .execute(&mut *transaction)
                                .await
                                .map_err(fail)?;
                            }
                        }
                        let recorded: Option<Option<String>> = sqlx::query_scalar(RECORDED_NAMESPACE)
                            .bind(&key)
                            .fetch_optional(&mut *transaction)
                            .await
                            .map_err(fail)?;
                        let bare: Option<Option<String>> = if recorded.is_none() && key != migration.file {
                            sqlx::query_scalar(RECORDED_NAMESPACE)
                                .bind(&migration.file)
                                .fetch_optional(&mut *transaction)
                                .await
                                .map_err(fail)?
                        } else {
                            None
                        };
                        let has_legacy_row = matches!(bare, Some(None))
                            || key == migration.file && matches!(recorded, Some(None));
                        if has_legacy_row && plan.adopt_legacy(&migration.file)? {
                            sqlx::query(
                                r#"UPDATE "_molecule_migrations" SET "file" = $1, "namespace" = $2
                                   WHERE "file" = $3 AND "namespace" IS NULL"#,
                            )
                            .bind(&key)
                            .bind(plan.namespace().unwrap_or_default())
                            .bind(&migration.file)
                            .execute(&mut *transaction)
                            .await
                            .map_err(fail)?;
                        }
                        let pending = recorded.is_none() && !has_legacy_row;
                        if pending {
                            let outcome = match transaction_body(&migration.sql, Dialect::$dialect) {
                                Some(sql) => $apply(&mut transaction, sql).await.map_err(fail),
                                None => Err(MigrationError::InvalidTransaction { file: key.clone() }),
                            };
                            if let Err(error) = outcome {
                                drop(transaction);
                                failures.push(error);
                                continue;
                            }
                            sqlx::query(RECORD)
                                .bind(&key)
                                .bind(plan.namespace().unwrap_or_default())
                                .execute(&mut *transaction)
                                .await
                                .map_err(fail)?;
                        }
                        $($reconcile(
                            &mut transaction,
                            &ownership,
                            &migration.file,
                            &key,
                            &mut summary.warnings,
                            &self.reporter,
                        ).await.map_err(fail)?;)?
                        transaction.commit().await.map_err(fail)?;
                        if pending {
                            summary.applied.push(key);
                        } else {
                            summary.skipped.push(key);
                        }
                    }
                    match failures.len() {
                        0 => Ok(summary),
                        1 => Err(failures.pop().expect("one failed migration")),
                        _ => Err(MigrationError::MultipleFiles(failures)),
                    }
                })
            }
        }
    };
}

pub(crate) use implement_migrator;

/// Allow one outer transaction wrapper while leaving ledger ownership to the runner.
pub(crate) fn transaction_body(sql: &str, dialect: Dialect) -> Option<&str> {
    let masked = mask(sql, dialect);
    let mut offset = 0;
    let mut begin = None;
    let mut end = None;
    let mut first = true;
    let mut trigger = false;
    for statement in masked.split_inclusive(';') {
        let start = offset;
        offset += statement.len();
        let command = statement
            .trim_start_matches(|character: char| {
                character.is_whitespace() || character == '\u{feff}'
            })
            .trim_end_matches(';')
            .trim();
        if command.is_empty() {
            continue;
        }
        let upper = command.to_ascii_uppercase();
        let words = upper.split_ascii_whitespace().collect::<Vec<_>>();
        if trigger {
            if words == ["END"] {
                trigger = false;
            }
            continue;
        }
        if end.is_some() {
            return None;
        }
        match words.as_slice() {
            ["CREATE", "TRIGGER", ..] | ["CREATE", "TEMP" | "TEMPORARY", "TRIGGER", ..]
                if dialect == Dialect::Sqlite =>
            {
                trigger = true;
            }
            ["BEGIN"]
            | [
                "BEGIN",
                "TRANSACTION" | "WORK" | "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE",
            ]
            | [
                "BEGIN",
                "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE",
                "TRANSACTION",
            ]
            | ["START", "TRANSACTION"]
                if first =>
            {
                begin = Some(offset);
            }
            ["COMMIT" | "END"] | ["COMMIT" | "END", "TRANSACTION" | "WORK"] if begin.is_some() => {
                end = Some(start);
            }
            [
                "BEGIN" | "COMMIT" | "END" | "ABORT" | "ROLLBACK" | "SAVEPOINT" | "RELEASE",
                ..,
            ]
            | ["START" | "PREPARE", "TRANSACTION", ..] => return None,
            _ => {}
        }
        first = false;
    }
    match (begin, end) {
        (Some(begin), Some(end)) => sql.get(begin..end),
        (None, None) => Some(sql),
        _ => None,
    }
}

pub(crate) fn mask(sql: &str, dialect: Dialect) -> String {
    mask_tokens(sql, dialect, false)
}

pub(crate) fn mask_tokens(sql: &str, dialect: Dialect, retain_identifiers: bool) -> String {
    let bytes = sql.as_bytes();
    let mut masked = bytes.to_vec();
    let mut cursor = 0;
    while cursor < bytes.len() {
        let skip = match bytes[cursor..] {
            [b'-', b'-', ..] => Some(
                cursor
                    + bytes[cursor..]
                        .iter()
                        .position(|byte| *byte == b'\n')
                        .unwrap_or(bytes.len() - cursor),
            ),
            [b'/', b'*', ..] => Some(skip_comment(
                bytes,
                cursor + 2,
                dialect == Dialect::Postgres,
            )),
            [quote @ (b'\'' | b'"'), ..] => {
                let escape = dialect == Dialect::Postgres
                    && quote == b'\''
                    && is_escape_string_prefix(bytes, cursor);
                Some(skip_quote(bytes, cursor + 1, quote, escape))
            }
            [quote @ (b'`' | b'['), ..] if dialect == Dialect::Sqlite => Some(skip_quote(
                bytes,
                cursor + 1,
                if quote == b'[' { b']' } else { quote },
                false,
            )),
            [b'$', ..] if dialect == Dialect::Postgres => {
                dollar_delimiter(bytes, cursor).map(|delimiter| {
                    bytes[delimiter.end..]
                        .windows(delimiter.len())
                        .position(|window| window == &bytes[delimiter.clone()])
                        .map_or(bytes.len(), |offset| {
                            delimiter.end + offset + delimiter.len()
                        })
                })
            }
            _ => None,
        };
        if let Some(end) = skip {
            if !retain_identifiers || !matches!(bytes[cursor], b'"' | b'`' | b'[') {
                masked[cursor..end].fill(b' ');
            }
            cursor = end;
        } else {
            cursor += 1;
        }
    }
    String::from_utf8(masked).expect("masking complete SQL tokens preserves UTF-8")
}

pub(crate) fn skip_comment(bytes: &[u8], mut cursor: usize, nested: bool) -> usize {
    let mut depth = 1;
    while cursor + 1 < bytes.len() {
        match &bytes[cursor..cursor + 2] {
            b"/*" if nested => {
                depth += 1;
                cursor += 2;
            }
            b"*/" => {
                cursor += 2;
                depth -= 1;
                if depth == 0 {
                    return cursor;
                }
            }
            _ => cursor += 1,
        }
    }
    bytes.len()
}

pub(crate) fn skip_quote(bytes: &[u8], mut cursor: usize, quote: u8, escape: bool) -> usize {
    while let Some(&byte) = bytes.get(cursor) {
        cursor += 1;
        if escape && byte == b'\\' && cursor < bytes.len() {
            cursor += 1;
        } else if byte == quote {
            if quote == b']' || bytes.get(cursor) != Some(&quote) {
                return cursor;
            }
            cursor += 1;
        }
    }
    cursor
}

pub(crate) fn dollar_delimiter(bytes: &[u8], start: usize) -> Option<Range<usize>> {
    let rest = bytes.get(start + 1..)?;
    if rest.first()?.is_ascii_digit() {
        return None;
    }
    let tag = rest
        .iter()
        .take_while(|byte| byte.is_ascii_alphanumeric() || **byte == b'_')
        .count();
    (rest.get(tag) == Some(&b'$')).then_some(start..start + tag + 2)
}

pub(crate) fn is_escape_string_prefix(bytes: &[u8], quote_pos: usize) -> bool {
    quote_pos > 0
        && matches!(bytes[quote_pos - 1], b'e' | b'E')
        && (quote_pos == 1
            || !matches!(
                bytes[quote_pos - 2],
                b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'$'
            ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transaction_body_accepts_postgres_work_and_start_transaction_and_respects_escape_boundaries()
    {
        assert_eq!(
            transaction_body("BEGIN WORK; SELECT 1; COMMIT WORK;", Dialect::Postgres)
                .map(str::trim),
            Some("SELECT 1;")
        );
        assert_eq!(
            transaction_body("START TRANSACTION; SELECT 2; END WORK;", Dialect::Postgres)
                .map(str::trim),
            Some("SELECT 2;")
        );
        assert_eq!(
            transaction_body("BEGIN; SAVEPOINT s; COMMIT;", Dialect::Postgres),
            None
        );
        // Word-boundary check: WHERE'a\\' is a regular string (NOT E'...'), so the closing quote ends at '\''.
        let masked = mask("SELECT 1 WHERE'a\\' OR 1=1; BEGIN;", Dialect::Postgres);
        assert!(masked.contains("BEGIN"));
        // Real E'a\'' escapes the inner single quote, so BEGIN stays inside the literal and is masked.
        let escaped = mask("SELECT E'a\\' BEGIN';", Dialect::Postgres);
        assert!(!escaped.contains("BEGIN"));
    }
}
