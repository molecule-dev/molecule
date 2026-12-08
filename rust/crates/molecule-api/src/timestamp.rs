//! ISO-8601 timestamp serialization matching the Molecule JSON contracts.

use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serializer;

pub fn serialize_iso_millis<S: Serializer>(
    value: &DateTime<Utc>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&value.to_rfc3339_opts(SecondsFormat::Millis, true))
}

pub fn serialize_optional_iso_millis<S: Serializer>(
    value: &Option<DateTime<Utc>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match value {
        Some(at) => serialize_iso_millis(at, serializer),
        None => serializer.serialize_none(),
    }
}
