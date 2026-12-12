//! Cloudflare D1 databases over an explicitly configured binding.

mod rest;

pub use rest::{DEFAULT_API_URL, RestBinding, RestOptions};

use std::{future::Future, pin::Pin, sync::Arc};

use async_trait::async_trait;
use chrono::SecondsFormat;
use molecule_api::database::{
    Cell, Connection, Database, DatabaseError, DatabaseFuture, ErrorKind, Field, Parameter,
    QueryResult, Transaction,
    sql_compatibility::{SqlCapabilities, SqlCapability, SqlFeature},
    sqlite_syntax::{Placeholder, placeholders},
};
use serde_json::{Map, Number, Value};

type Result<T> = std::result::Result<T, DatabaseError>;

/// Rows and metadata for one platform statement.
#[derive(Default)]
pub struct BindingResult {
    pub rows: Vec<Map<String, Value>>,
    pub changes: Option<u64>,
}

/// The platform executes one prepared statement with ordinal parameters.
#[async_trait]
pub trait D1Binding: Send + Sync {
    async fn query(&self, sql: &str, parameters: &[Value]) -> Result<BindingResult>;
}

#[derive(Clone)]
pub struct D1 {
    binding: Arc<dyn D1Binding>,
}

impl D1 {
    pub fn new(binding: Arc<dyn D1Binding>) -> Self {
        Self { binding }
    }

    /// SQL constructs supported by Cloudflare D1 (SQLite with out-of-band migrations).
    pub fn sql_capabilities() -> SqlCapabilities {
        sql_capabilities()
    }

    async fn execute(&self, sql: &str, supplied: &[Parameter<'_>]) -> Result<QueryResult> {
        let (sql, params) = bind(sql, supplied)?;
        let result = self.binding.query(&sql, &params).await?;
        let fields = result
            .rows
            .first()
            .into_iter()
            .flat_map(|row| row.keys())
            .map(|name| Field {
                name: name.clone(),
                data_type_id: None,
            })
            .collect();
        let row_count = if result.rows.is_empty() {
            result.changes.unwrap_or_default()
        } else {
            result.rows.len() as u64
        };
        let rows = result
            .rows
            .into_iter()
            .map(|row| {
                row.into_iter()
                    .map(|(name, value)| (name, cell(value)))
                    .collect()
            })
            .collect();
        Ok(QueryResult {
            rows,
            row_count: Some(row_count),
            fields,
        })
    }
}

impl Database for D1 {
    fn supports_interactive_transactions(&self) -> bool {
        false
    }

    fn query<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(self.execute(text, parameters))
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        Box::pin(async { Ok(Box::new(self.clone()) as Box<dyn Connection>) })
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        Box::pin(async {
            Err(DatabaseError::new(
                ErrorKind::Query,
                Some("D1_INTERACTIVE_TRANSACTION_UNSUPPORTED".into()),
                None,
            ))
        })
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async {})
    }
}

impl Connection for D1 {
    fn query<'a>(
        &'a mut self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(self.execute(text, parameters))
    }
}

fn bind(sql: &str, supplied: &[Parameter<'_>]) -> Result<(String, Vec<Value>)> {
    let mut query = String::with_capacity(sql.len());
    let mut values = Vec::new();
    let mut offset = 0;
    let mut mode = None;
    let mut referenced = 0;
    for parameter in placeholders(sql) {
        let numbered = matches!(parameter, Placeholder::Numbered { .. });
        if mode
            .replace(numbered)
            .is_some_and(|active| active != numbered)
        {
            return Err(invalid_params());
        }
        let (range, slot) = match parameter {
            Placeholder::Anonymous(range) => (range, values.len()),
            Placeholder::Numbered { range, index } => (
                range,
                index
                    .and_then(|index| index.checked_sub(1))
                    .ok_or_else(invalid_params)?,
            ),
        };
        query.push_str(&sql[offset..range.start]);
        query.push('?');
        offset = range.end;
        values.push(value(*supplied.get(slot).ok_or_else(invalid_params)?)?);
        referenced = referenced.max(slot + 1);
    }
    if mode.is_some() && referenced != supplied.len() {
        return Err(invalid_params());
    }
    query.push_str(&sql[offset..]);
    Ok((query, values))
}

fn value(parameter: Parameter<'_>) -> Result<Value> {
    Ok(match parameter {
        Parameter::Null(_) => Value::Null,
        Parameter::Boolean(value) => i64::from(value).into(),
        Parameter::Integer(value) if value.unsigned_abs() < (1_u64 << 53) => value.into(),
        Parameter::Integer(_) => return Err(invalid_params()),
        Parameter::Float(value) => Number::from_f64(value).ok_or_else(invalid_params)?.into(),
        Parameter::Text(value) => value.into(),
        Parameter::Bytes(value) => value
            .iter()
            .copied()
            .map(|byte| Value::Number(byte.into()))
            .collect::<Vec<_>>()
            .into(),
        Parameter::Uuid(value) => value.to_string().into(),
        Parameter::Date(value) => value.to_string().into(),
        Parameter::Timestamp(value) => value.to_rfc3339_opts(SecondsFormat::Millis, true).into(),
        Parameter::Json(value) => value.to_string().into(),
    })
}

fn cell(value: Value) -> Cell {
    match value {
        Value::Null => Cell::Null,
        Value::Bool(value) => Cell::Boolean(value),
        Value::Number(value) => value.as_i64().map_or_else(
            || Cell::Float(value.as_f64().expect("valid JSON number")),
            Cell::Integer,
        ),
        Value::String(value) => Cell::Text(value),
        Value::Array(bytes)
            if bytes.iter().all(|byte| {
                byte.as_u64()
                    .is_some_and(|number| u8::try_from(number).is_ok())
            }) =>
        {
            Cell::Bytes(
                bytes
                    .into_iter()
                    .map(|byte| byte.as_u64().expect("validated byte") as u8)
                    .collect(),
            )
        }
        value => Cell::Json(value),
    }
}

/// SQL constructs supported by Cloudflare D1 (SQLite with out-of-band migrations).
pub fn sql_capabilities() -> SqlCapabilities {
    SqlCapabilities::from([
        (
            SqlFeature::FkReferentialAction,
            SqlCapability::native(
                "D1 runs SQLite, whose engine enforces the action; D1 schema is applied out of band with `wrangler d1 migrations apply`, so the bond itself sets no pragma.",
            ),
        ),
        (
            SqlFeature::PartialIndex,
            SqlCapability::native(
                "D1 runs SQLite and supports partial indexes; the statement applies as written.",
            ),
        ),
        (
            SqlFeature::UniquePartialIndex,
            SqlCapability::native(
                "D1 runs SQLite and supports UNIQUE partial indexes; only rows matching the predicate are constrained.",
            ),
        ),
    ])
}

fn invalid_params() -> DatabaseError {
    DatabaseError::new(ErrorKind::InvalidParameters, None, None)
}
