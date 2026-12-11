use std::{
    fmt, io,
    path::{Component, Path, PathBuf},
};

use glob::{MatchOptions, Pattern, glob_with};
use molecule_api::{database::DatabaseError, secrets::SecretValue};
use sqlx::{ConnectOptions, Connection as _};

use crate::{
    FailureReporter, Operation,
    migrations::{Dialect, dollar_delimiter, skip_comment, skip_quote, transaction_body},
};

use super::{Postgres, connection_options};

/// Trusted, one-off PostgreSQL setup scripts and optional literal substitutions.
pub struct PostgresSetupOptions<'a> {
    pub directory: &'a Path,
    pub pattern: &'a str,
    pub database: Option<&'a str>,
    pub user: Option<&'a str>,
    pub password: Option<&'a SecretValue>,
}

impl<'a> PostgresSetupOptions<'a> {
    pub fn new(directory: &'a Path) -> Self {
        Self {
            directory,
            pattern: "**/__setup__/*.sql",
            database: None,
            user: None,
            password: None,
        }
    }
}

/// A setup file that could not be read, validated or applied.
#[derive(Debug)]
pub struct PostgresSetupFileError {
    pub path: PathBuf,
    pub error: DatabaseError,
}

/// Setup attempts every discovered file and returns all per-file failures.
#[derive(Debug)]
pub enum PostgresSetupError {
    Discovery(io::Error),
    Connect(DatabaseError),
    Files(Vec<PostgresSetupFileError>),
}

impl fmt::Display for PostgresSetupError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Discovery(_) => {
                formatter.write_str("could not discover PostgreSQL setup scripts")
            }
            Self::Connect(error) => error.fmt(formatter),
            Self::Files(files) => {
                write!(formatter, "{} PostgreSQL setup scripts failed", files.len())
            }
        }
    }
}

impl std::error::Error for PostgresSetupError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Discovery(error) => Some(error),
            Self::Connect(error) => Some(error),
            Self::Files(_) => None,
        }
    }
}

impl Postgres {
    /// Apply one-off SQL files without adding them to the migration ledger.
    /// Files are restricted to the requested directory and run in lexical order.
    /// Legacy identifiers in double quotes and passwords in single quotes are
    /// substituted as literals, never as fragments of executable SQL.
    pub async fn setup(
        url: &str,
        options: PostgresSetupOptions<'_>,
        reporter: FailureReporter,
    ) -> Result<(), PostgresSetupError> {
        let files = discover(&options)
            .await
            .map_err(PostgresSetupError::Discovery)?;
        let options_for_connection = connection_options(url)
            .map_err(|error| PostgresSetupError::Connect(reporter.driver(Operation::Open, error)))?
            .disable_statement_logging();
        let mut connection = options_for_connection.connect().await.map_err(|error| {
            PostgresSetupError::Connect(reporter.driver(Operation::Connect, error))
        })?;
        let mut failures = Vec::new();
        for path in files {
            let applied = apply(&mut connection, &path, &options).await;
            if let Err(error) = applied {
                failures.push(PostgresSetupFileError {
                    path,
                    error: reporter.driver(Operation::Migrate, error),
                });
            }
        }
        let close = connection.close().await;
        if failures.is_empty() {
            close.map_err(|error| {
                PostgresSetupError::Connect(reporter.driver(Operation::Reset, error))
            })
        } else {
            if let Err(error) = close {
                reporter.driver(Operation::Reset, error);
            }
            Err(PostgresSetupError::Files(failures))
        }
    }
}

async fn discover(options: &PostgresSetupOptions<'_>) -> io::Result<Vec<PathBuf>> {
    if options.pattern.is_empty()
        || Path::new(options.pattern).components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected a relative PostgreSQL setup glob",
        ));
    }
    let directory = tokio::fs::canonicalize(options.directory).await?;
    let root = directory.to_str().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected a UTF-8 setup directory",
        )
    })?;
    let query = format!(
        "{}/{}",
        Pattern::escape(root.trim_end_matches(std::path::MAIN_SEPARATOR)),
        options.pattern
    );
    tokio::task::spawn_blocking(move || matching_files(&directory, &query))
        .await
        .map_err(io::Error::other)?
}

fn matching_files(directory: &Path, query: &str) -> io::Result<Vec<PathBuf>> {
    let entries = glob_with(
        query,
        MatchOptions {
            require_literal_separator: true,
            require_literal_leading_dot: true,
            ..MatchOptions::default()
        },
    )
    .map_err(io::Error::other)?;
    let mut files = Vec::new();
    for entry in entries {
        let path = entry.map_err(io::Error::other)?;
        let resolved = std::fs::canonicalize(&path)?;
        if !resolved.starts_with(directory) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "setup glob resolved outside its directory",
            ));
        }
        if std::fs::metadata(&resolved)?.is_file() {
            files.push(resolved);
        }
    }
    files.sort_unstable();
    files.dedup();
    Ok(files)
}

async fn apply(
    connection: &mut sqlx::PgConnection,
    path: &Path,
    options: &PostgresSetupOptions<'_>,
) -> Result<(), sqlx::Error> {
    let sql = tokio::fs::read_to_string(path).await?;
    let body = transaction_body(&sql, Dialect::Postgres).ok_or_else(|| {
        sqlx::Error::Protocol(
            "setup requires independently committed files or one outer transaction wrapper".into(),
        )
    })?;
    let sql = substitute(body, options)?;
    sqlx::raw_sql(&sql).execute(connection).await?;
    Ok(())
}

fn substitute(sql: &str, options: &PostgresSetupOptions<'_>) -> Result<String, sqlx::Error> {
    let bytes = sql.as_bytes();
    let mut result = String::with_capacity(sql.len());
    let mut written = 0;
    let mut cursor = 0;
    while cursor < bytes.len() {
        let start = cursor;
        match &bytes[cursor..] {
            [b'-', b'-', ..] => {
                cursor = bytes[cursor..]
                    .iter()
                    .position(|byte| *byte == b'\n')
                    .map_or(bytes.len(), |offset| cursor + offset);
            }
            [b'/', b'*', ..] => cursor = skip_comment(bytes, cursor + 2, true),
            [b'$', ..] => {
                cursor = dollar_delimiter(bytes, cursor).map_or(cursor + 1, |delimiter| {
                    bytes[delimiter.end..]
                        .windows(delimiter.len())
                        .position(|window| window == &bytes[delimiter.clone()])
                        .map_or(bytes.len(), |offset| {
                            delimiter.end + offset + delimiter.len()
                        })
                });
            }
            [quote @ (b'\'' | b'"'), ..] => {
                let escape =
                    *quote == b'\'' && crate::migrations::is_escape_string_prefix(bytes, cursor);
                cursor = skip_quote(bytes, cursor + 1, *quote, escape);
                let replacement = match &sql[start..cursor] {
                    "\"molecule-database\"" => options.database.map(quoted_identifier),
                    "\"molecule-user\"" => options.user.map(quoted_identifier),
                    "'molecule-password'" => options
                        .password
                        .map(|secret| quoted_literal(secret.expose())),
                    _ => None,
                };
                if let Some(replacement) = replacement {
                    let start = start - usize::from(escape);
                    result.push_str(&sql[written..start]);
                    result.push_str(&replacement?);
                    written = cursor;
                }
            }
            _ => cursor += 1,
        }
    }
    result.push_str(&sql[written..]);
    Ok(result)
}

fn quoted_identifier(value: &str) -> Result<String, sqlx::Error> {
    if !(1..=63).contains(&value.len()) || value.contains('\0') {
        return Err(sqlx::Error::Protocol(
            "invalid PostgreSQL setup identifier".into(),
        ));
    }
    Ok(format!("\"{}\"", value.replace('"', "\"\"")))
}

fn quoted_literal(value: &str) -> Result<String, sqlx::Error> {
    if value.contains('\0') {
        return Err(sqlx::Error::Protocol(
            "invalid PostgreSQL setup literal".into(),
        ));
    }
    Ok(format!(
        "E'{}'",
        value.replace('\\', "\\\\").replace('\'', "''")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn postgres_setup_substitutes_all_quoted_placeholders_and_rejects_invalid_inputs() {
        let dir = Path::new(".");
        let pw = SecretValue::new(r"pw'with\slash");
        let options = PostgresSetupOptions {
            database: Some("app\"db"),
            user: Some("app_user"),
            password: Some(&pw),
            ..PostgresSetupOptions::new(dir)
        };
        let sql = r#"
            -- "molecule-database" in line comment stays untouched
            /* "molecule-user" in block comment stays untouched */
            CREATE DATABASE "molecule-database";
            GRANT ALL ON DATABASE "molecule-database" TO "molecule-user";
            ALTER ROLE "molecule-user" WITH PASSWORD 'molecule-password';
            SELECT $$'molecule-password'$$ AS dollar_literal;
        "#;
        let out = substitute(sql, &options).unwrap();
        assert!(out.contains(r#"-- "molecule-database" in line comment"#));
        assert!(out.contains(r#"/* "molecule-user" in block comment"#));
        assert!(out.contains(r#"CREATE DATABASE "app""db";"#));
        assert!(out.contains(r#"GRANT ALL ON DATABASE "app""db" TO "app_user";"#));
        assert!(out.contains(r#"WITH PASSWORD E'pw''with\\slash';"#));
        assert!(out.contains(r#"SELECT $$'molecule-password'$$ AS dollar_literal;"#));

        // NUL bytes and identifiers > 63 bytes are rejected.
        let bad_id = "a".repeat(64);
        assert!(quoted_identifier(&bad_id).is_err());
        assert!(quoted_identifier("bad\0name").is_err());
        assert!(quoted_literal("bad\0pw").is_err());
    }
}
