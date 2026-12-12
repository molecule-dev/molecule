use std::collections::BTreeSet;

use chrono::{DateTime, Days, NaiveDate, SecondsFormat};
use duckdb::types::{TimeUnit, Value};
use molecule_api::database::{Cell, DatabaseError, ErrorKind, Parameter, Row};
use serde_json::{Map as JsonMap, Value as Json};

pub(super) fn parameter(value: Parameter<'_>) -> Value {
    match value {
        Parameter::Null(_) => Value::Null,
        Parameter::Boolean(value) => Value::Boolean(value),
        Parameter::Integer(value) => Value::BigInt(value),
        Parameter::Float(value) => Value::Double(value),
        Parameter::Text(value) => Value::Text(value.to_owned()),
        Parameter::Bytes(value) => Value::Blob(value.to_vec()),
        Parameter::Uuid(value) => Value::Text(value.to_string()),
        Parameter::Date(value) => Value::Text(value.to_string()),
        Parameter::Timestamp(value) => {
            Value::Timestamp(TimeUnit::Microsecond, value.timestamp_micros())
        }
        Parameter::Json(value) => Value::Text(value.to_string()),
    }
}

pub(super) fn cell(value: Value) -> Result<Cell, DatabaseError> {
    Ok(match value {
        Value::Null => Cell::Null,
        Value::Boolean(value) => Cell::Boolean(value),
        Value::TinyInt(value) => Cell::Integer(i64::from(value)),
        Value::SmallInt(value) => Cell::Integer(i64::from(value)),
        Value::Int(value) => Cell::Integer(i64::from(value)),
        Value::BigInt(value) => Cell::Integer(value),
        Value::HugeInt(value) => {
            i64::try_from(value).map_or_else(|_| Cell::Text(value.to_string()), Cell::Integer)
        }
        Value::UTinyInt(value) => Cell::Integer(i64::from(value)),
        Value::USmallInt(value) => Cell::Integer(i64::from(value)),
        Value::UInt(value) => Cell::Integer(i64::from(value)),
        Value::UBigInt(value) => {
            i64::try_from(value).map_or_else(|_| Cell::Text(value.to_string()), Cell::Integer)
        }
        Value::Float(value) => Cell::Float(f64::from(value)),
        Value::Double(value) => Cell::Float(value),
        Value::Decimal(value) => Cell::Text(value.to_string()),
        Value::Text(value) | Value::Enum(value) => Cell::Text(value),
        Value::Blob(value) => Cell::Bytes(value),
        Value::Date32(days) => {
            let epoch = NaiveDate::from_ymd_opt(1970, 1, 1).expect("Unix epoch");
            let date = if days < 0 {
                epoch.checked_sub_days(Days::new(u64::from(days.unsigned_abs())))
            } else {
                epoch.checked_add_days(Days::new(u64::from(days.unsigned_abs())))
            };
            Cell::Text(
                date.ok_or_else(|| super::failure(ErrorKind::Decode))?
                    .to_string(),
            )
        }
        Value::Timestamp(unit, value) => {
            let timestamp = match unit {
                TimeUnit::Second => DateTime::from_timestamp(value, 0),
                TimeUnit::Millisecond => DateTime::from_timestamp_millis(value),
                TimeUnit::Microsecond => DateTime::from_timestamp_micros(value),
                TimeUnit::Nanosecond => Some(DateTime::from_timestamp_nanos(value)),
            };
            Cell::Text(
                timestamp
                    .ok_or_else(|| super::failure(ErrorKind::Decode))?
                    .to_rfc3339_opts(SecondsFormat::Millis, true),
            )
        }
        Value::List(values) | Value::Array(values) => Cell::Json(Json::Array(
            values
                .into_iter()
                .map(as_json)
                .collect::<Result<Vec<_>, _>>()?,
        )),
        Value::Struct(values) => Cell::Json(Json::Object(
            values
                .iter()
                .map(|(key, value)| Ok((key.clone(), as_json(value.clone())?)))
                .collect::<Result<_, DatabaseError>>()?,
        )),
        Value::Union(value) => return cell(*value),
        Value::Interval {
            months,
            days,
            nanos,
        } => Cell::Text(format!("{months} months {days} days {nanos} ns")),
        Value::Time64(_, value) => Cell::Text(value.to_string()),
        Value::Map(entries) => {
            let mut map = JsonMap::new();
            for (k, v) in entries.iter() {
                let key = match as_json(k.clone())? {
                    Json::String(s) => s,
                    other => other.to_string(),
                };
                map.insert(key, as_json(v.clone())?);
            }
            Cell::Json(Json::Object(map))
        }
    })
}

/// Parse JSON-typed columns (DuckDB stores `JSON` over `VARCHAR`) back into `Cell::Json` values.
/// Invalid JSON strings are preserved unchanged as `Cell::Text`.
pub fn parse_json_columns(rows: &mut [Row], json_columns: &BTreeSet<String>) {
    if json_columns.is_empty() {
        return;
    }
    for row in rows {
        for (column, cell) in row.iter_mut() {
            if !json_columns.contains(&column.to_ascii_lowercase()) {
                continue;
            }
            if let Cell::Text(raw) = cell
                && let Ok(parsed) = serde_json::from_str::<Json>(raw)
            {
                *cell = Cell::Json(parsed);
            }
        }
    }
}

fn as_json(value: Value) -> Result<Json, DatabaseError> {
    Ok(match cell(value)? {
        Cell::Null => Json::Null,
        Cell::Boolean(value) => Json::from(value),
        Cell::Integer(value) => Json::from(value),
        Cell::Float(value) => Json::from(value),
        Cell::Text(value) => Json::from(value),
        Cell::Bytes(value) => Json::from(value),
        Cell::Json(value) => value,
    })
}
