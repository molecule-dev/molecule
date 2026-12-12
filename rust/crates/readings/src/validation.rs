//! Request validation for the readings resource.

use chrono::{DateTime, Utc};
use molecule_api::middleware::validation::{Schema, ValidationIssue, coerce_number};
use serde_json::{Map, Value};

use crate::{Granularity, ReadingInput, ReadingQuery, parse_timestamp};

#[derive(Default)]
struct Issues(Vec<ValidationIssue>);

impl Issues {
    fn add(&mut self, field: impl Into<String>, code: &str, message: impl Into<String>) {
        self.0.push(ValidationIssue::new(field, message, code));
    }

    fn expected(&mut self, field: &str, kind: &str, value: Option<&Value>) {
        self.0.push(ValidationIssue::expected(field, kind, value));
    }

    fn finish(self) -> Result<(), Vec<ValidationIssue>> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(self.0)
        }
    }
}

fn text(issues: &mut Issues, field: &str, value: Option<&Value>) -> Option<String> {
    let Some(value) = value.and_then(Value::as_str) else {
        issues.expected(field, "string", value);
        return None;
    };
    Some(value.to_owned())
}

fn check_length(issues: &mut Issues, field: &str, value: &str, min: usize, max: usize) {
    let len = value.chars().count();
    if len < min {
        issues.add(
            field,
            "too_small",
            format!("Too small: expected string to have >={min} characters"),
        );
    } else if len > max {
        issues.add(
            field,
            "too_big",
            format!("Too big: expected string to have <={max} characters"),
        );
    }
}

fn parse_reading(input: &Value, field: &str, issues: &mut Issues) -> Option<ReadingInput> {
    let Some(object) = input.as_object() else {
        issues.expected(field, "object", Some(input));
        return None;
    };
    let path = |name: &str| {
        if field.is_empty() {
            name.to_owned()
        } else {
            format!("{field}.{name}")
        }
    };
    let mut bounded_text = |name: &str, min, max| {
        let field = path(name);
        let value = text(issues, &field, object.get(name))?;
        check_length(issues, &field, &value, min, max);
        Some(value)
    };
    let sensor_id = bounded_text("sensor_id", 1, 120);
    let metric = bounded_text("metric", 1, 80);
    let value = object.get("value").and_then(Value::as_f64);
    if value.is_none() {
        issues.expected(&path("value"), "number", object.get("value"));
    }
    let unit = object
        .get("unit")
        .filter(|value| !value.is_null())
        .and_then(|value| {
            let field = path("unit");
            let unit = text(issues, &field, Some(value))?;
            check_length(issues, &field, &unit, 0, 40);
            Some(unit)
        });
    let recorded_at = object
        .get("recorded_at")
        .and_then(|value| text(issues, &path("recorded_at"), Some(value)));
    if recorded_at
        .as_deref()
        .is_some_and(|value| parse_timestamp(value).is_none())
    {
        issues.add(path("recorded_at"), "invalid_format", "Invalid timestamp");
    }
    let metadata = object.get("metadata").and_then(|value| {
        if let Some(metadata) = value.as_object() {
            Some(metadata.clone())
        } else {
            issues.expected(&path("metadata"), "record", Some(value));
            None
        }
    });
    Some(ReadingInput {
        sensor_id: sensor_id?,
        metric: metric?,
        value: value?,
        unit,
        recorded_at,
        metadata,
    })
}

pub(crate) struct ReadingSchema;

impl Schema for ReadingSchema {
    type Output = ReadingInput;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let mut issues = Issues::default();
        let reading = parse_reading(&input, "", &mut issues);
        issues.finish()?;
        Ok(reading.expect("a valid reading has all required fields"))
    }
}

pub(crate) struct BulkSchema;

impl Schema for BulkSchema {
    type Output = Vec<ReadingInput>;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let object = input
            .as_object()
            .ok_or_else(|| vec![ValidationIssue::expected("", "object", Some(&input))])?;
        let input = object.get("readings");
        let readings = input
            .and_then(Value::as_array)
            .ok_or_else(|| vec![ValidationIssue::expected("readings", "array", input)])?;
        let size_issue = match readings.len() {
            0 => Some(ValidationIssue::new(
                "readings",
                "Too small: expected array to have >=1 items",
                "too_small",
            )),
            1..=10_000 => None,
            _ => Some(ValidationIssue::new(
                "readings",
                "Too big: expected array to have <=10000 items",
                "too_big",
            )),
        };
        if let Some(issue) = size_issue {
            return Err(vec![issue]);
        }
        let mut issues = Issues::default();
        let readings = readings
            .iter()
            .enumerate()
            .filter_map(|(index, input)| {
                parse_reading(input, &format!("readings.{index}"), &mut issues)
            })
            .collect();
        issues.finish()?;
        Ok(readings)
    }
}

fn validate_date(
    issues: &mut Issues,
    field: &'static str,
    value: Option<&str>,
) -> Option<DateTime<Utc>> {
    let value = value.filter(|value| !value.is_empty())?;
    if let Some(parsed) = parse_timestamp(value) {
        return Some(parsed);
    }
    issues.add(field, "invalid_format", "Invalid timestamp");
    None
}

fn query_string<'a>(
    query: &'a Map<String, Value>,
    issues: &mut Issues,
    field: &'static str,
) -> Option<&'a str> {
    match query.get(field) {
        None => None,
        Some(Value::String(value)) => Some(value),
        Some(_) => {
            issues.expected(field, "string", query.get(field));
            None
        }
    }
}

fn query_limit(value: &Value, issues: &mut Issues) -> Option<u32> {
    const MAX_SAFE_INT: f64 = 9_007_199_254_740_991.0;
    let limit = coerce_number(value);
    let invalid = match limit {
        n if n.is_nan() => Some("Invalid input: expected number, received NaN"),
        f64::INFINITY => Some("Invalid input: expected number, received Infinity"),
        f64::NEG_INFINITY => Some("Invalid input: expected number, received -Infinity"),
        n if n.fract() != 0.0 => Some("Invalid input: expected int, received number"),
        _ => None,
    };
    if let Some(message) = invalid {
        issues.add("limit", "invalid_type", message);
        return None;
    }
    if limit > MAX_SAFE_INT {
        issues.add(
            "limit",
            "too_big",
            "Too big: expected int to be <=9007199254740991",
        );
    } else if limit < -MAX_SAFE_INT {
        issues.add(
            "limit",
            "too_small",
            "Too small: expected int to be >=-9007199254740991",
        );
    }
    if limit < 1.0 {
        issues.add("limit", "too_small", "Too small: expected number to be >=1");
    } else if limit > 10_000.0 {
        issues.add("limit", "too_big", "Too big: expected number to be <=10000");
    } else {
        return Some(limit as u32);
    }
    None
}

pub(crate) struct QuerySchema;

impl Schema for QuerySchema {
    type Output = (Granularity, ReadingQuery);

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let query = input
            .as_object()
            .ok_or_else(|| vec![ValidationIssue::expected("", "object", Some(&input))])?;
        let mut issues = Issues::default();
        let sensor_id = query_string(query, &mut issues, "sensor_id").map(str::to_owned);
        let metric = query_string(query, &mut issues, "metric").map(str::to_owned);
        let from = query_string(query, &mut issues, "from");
        let to = query_string(query, &mut issues, "to");
        let granularity = match query.get("granularity") {
            None => Granularity::Raw,
            Some(value) if value == "raw" => Granularity::Raw,
            Some(value) if value == "5min" => Granularity::FiveMinutes,
            Some(value) if value == "hour" => Granularity::Hour,
            Some(value) if value == "day" => Granularity::Day,
            _ => {
                issues.add(
                    "granularity",
                    "invalid_value",
                    "Invalid option: expected one of \"raw\"|\"5min\"|\"hour\"|\"day\"",
                );
                Granularity::Raw
            }
        };
        let limit = query
            .get("limit")
            .and_then(|value| query_limit(value, &mut issues));
        let from = validate_date(&mut issues, "from", from);
        let to = validate_date(&mut issues, "to", to);
        issues.finish()?;
        Ok((
            granularity,
            ReadingQuery {
                sensor_id,
                metric,
                from,
                to,
                limit,
            },
        ))
    }
}
