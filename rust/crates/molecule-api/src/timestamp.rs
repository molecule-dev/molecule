//! ISO-8601 timestamp serialization matching the Molecule JSON contracts.

use chrono::{DateTime, Days, NaiveDate, SecondsFormat, Utc};
use serde::Serializer;

/// A date-only input failed the legacy ISO calendar rules.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CalendarDateError {
    InvalidFormat,
    OutOfRange,
}

/// Parse a date-only `YYYY-MM-DD` value with JavaScript's short-month rollover.
pub fn parse_iso_date_with_rollover(value: &str) -> Result<NaiveDate, CalendarDateError> {
    if !matches!(value.as_bytes(),
        [y1, y2, y3, y4, b'-', m1, m2, b'-', d1, d2]
            if [y1, y2, y3, y4, m1, m2, d1, d2].into_iter().all(u8::is_ascii_digit))
    {
        return Err(CalendarDateError::InvalidFormat);
    }
    let year = value[..4]
        .parse()
        .map_err(|_| CalendarDateError::InvalidFormat)?;
    let month = value[5..7]
        .parse()
        .map_err(|_| CalendarDateError::InvalidFormat)?;
    let day = value[8..]
        .parse::<u64>()
        .map_err(|_| CalendarDateError::InvalidFormat)?;
    if !(1..=31).contains(&day) {
        return Err(CalendarDateError::OutOfRange);
    }
    NaiveDate::from_ymd_opt(year, month, 1)
        .and_then(|first| first.checked_add_days(Days::new(day - 1)))
        .ok_or(CalendarDateError::OutOfRange)
}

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
