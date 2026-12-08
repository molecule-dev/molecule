//! SQLite with validated positional parameters and safe file defaults.

use std::str::FromStr;
use std::time::Duration;

use chrono::SecondsFormat;
use futures_util::TryStreamExt;
use molecule_api::database::{
    Cell, DatabaseError, Field, Parameter, QueryResult, Row,
    sql_compatibility::{SqlCapabilities, SqlCapability, SqlFeature},
    sqlite_syntax::{Placeholder, placeholders},
};
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions, SqliteRow,
};
use sqlx::{
    Column, ConnectOptions, Either, Executor, Row as _, Statement as _, TypeInfo, ValueRef,
};

use crate::FailureReporter;
use crate::adapter::implement_pool;

/// A pooled SQLite database. An in-memory database leases one connection.
pub struct Sqlite {
    pool: SqlitePool,
    reporter: FailureReporter,
}

impl Sqlite {
    /// SQL constructs supported by the configured SQLite connection pool.
    pub fn sql_capabilities() -> SqlCapabilities {
        SqlCapabilities::from([
            (
                SqlFeature::FkReferentialAction,
                SqlCapability::native(
                    "This bond sets PRAGMA foreign_keys = ON on every connection so SQLite enforces referential actions.",
                ),
            ),
            (
                SqlFeature::PartialIndex,
                SqlCapability::native(
                    "The bond preserves SQLite partial index predicates when translating PostgreSQL type and function syntax.",
                ),
            ),
            (
                SqlFeature::UniquePartialIndex,
                SqlCapability::native(
                    "SQLite enforces unique partial indexes only for rows that match the predicate.",
                ),
            ),
        ])
    }

    /// Open a SQLite URL and apply foreign keys, a busy timeout and file WAL.
    pub async fn open(url: &str, reporter: FailureReporter) -> Result<Self, DatabaseError> {
        let options = SqliteConnectOptions::from_str(url)
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        let in_memory = options.get_filename().as_os_str() == ":memory:";
        let options = options
            .create_if_missing(true)
            .foreign_keys(true)
            .busy_timeout(Duration::from_secs(5))
            .journal_mode(if in_memory {
                SqliteJournalMode::Memory
            } else {
                SqliteJournalMode::Wal
            })
            .disable_statement_logging();
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .map_err(|error| reporter.driver(Operation::Open, error))?;
        Ok(Self { pool, reporter })
    }
}

implement_pool!(Sqlite, sqlx::Sqlite, Sqlite);
crate::migrations::implement_migrator!(
    Sqlite,
    "BEGIN IMMEDIATE",
    crate::migrations::SQLITE_LEDGER,
    Sqlite,
    "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    crate::migrations::apply_sqlite,
    crate::migrations::TableOwnership::from_plan,
    crate::migrations::reconcile_sqlite
);

async fn query_on<'a>(
    connection: &'a mut sqlx::SqliteConnection,
    reporter: &'a FailureReporter,
    text: &'a str,
    parameters: &'a [Parameter<'a>],
) -> Result<QueryResult, DatabaseError> {
    if !valid_parameters(text, parameters.len()) {
        return Err(reporter.parameters());
    }
    let statement = (&mut *connection)
        .prepare(text)
        .await
        .map_err(|error| reporter.driver(Operation::Query, error))?;
    let fields = statement
        .columns()
        .iter()
        .map(|column| Field {
            name: column.name().to_owned(),
            data_type_id: None,
        })
        .collect::<Vec<_>>();
    let mut query = statement.query();
    for &parameter in parameters {
        query = match parameter {
            Parameter::Null(_) => query.bind(None::<String>),
            Parameter::Boolean(value) => query.bind(value),
            Parameter::Integer(value) => query.bind(value),
            Parameter::Float(value) => query.bind(value),
            Parameter::Text(value) => query.bind(value),
            Parameter::Bytes(value) => query.bind(value),
            Parameter::Uuid(value) => query.bind(value.to_string()),
            Parameter::Date(value) => query.bind(value.to_string()),
            Parameter::Timestamp(value) => {
                query.bind(value.to_rfc3339_opts(SecondsFormat::Millis, true))
            }
            Parameter::Json(value) => query.bind(sqlx::types::Json(value)),
        };
    }
    let mut rows = (&mut *connection).fetch_many(query);
    let mut output = QueryResult {
        fields,
        ..QueryResult::default()
    };
    while let Some(item) = rows
        .try_next()
        .await
        .map_err(|error| reporter.driver(Operation::Query, error))?
    {
        match item {
            Either::Left(result) => {
                let count = if output.fields.is_empty() {
                    result.rows_affected()
                } else {
                    output.rows.len() as u64
                };
                output.row_count = Some(count);
            }
            Either::Right(row) => {
                output.rows.push(
                    parse_row(&row).map_err(|error| reporter.driver(Operation::Query, error))?,
                );
            }
        }
    }
    Ok(output)
}

fn parse_row(row: &SqliteRow) -> Result<Row, sqlx::Error> {
    row.columns()
        .iter()
        .enumerate()
        .map(|(index, column)| {
            let raw = row.try_get_raw(index)?;
            let cell = if raw.is_null() {
                Cell::Null
            } else {
                match raw.type_info().name() {
                    "INTEGER" => Cell::Integer(row.try_get_unchecked(index)?),
                    "REAL" => Cell::Float(row.try_get_unchecked(index)?),
                    "BLOB" => Cell::Bytes(row.try_get_unchecked(index)?),
                    "BOOLEAN" => Cell::Boolean(row.try_get_unchecked(index)?),
                    _ => Cell::Text(row.try_get_unchecked(index)?),
                }
            };
            Ok((column.name().to_owned(), cell))
        })
        .collect()
}

// SQLx's SQLite driver binds missing values as NULL and accepts `$0` internally.
// Validate the full arity first so these cases are deterministic across providers.
fn valid_parameters(text: &str, supplied: usize) -> bool {
    let mut numbered = 0;
    let mut anonymous = 0;
    for placeholder in placeholders(text) {
        match placeholder {
            Placeholder::Anonymous(_) => anonymous += 1,
            Placeholder::Numbered { index, .. } => {
                let Some(index) = index.filter(|index| *index > 0 && *index <= supplied) else {
                    return false;
                };
                numbered = numbered.max(index);
            }
        }
    }
    (numbered == 0 || anonymous == 0) && numbered.max(anonymous) == supplied
}
