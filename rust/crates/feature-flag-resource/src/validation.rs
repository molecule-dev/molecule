use std::num::NonZeroU32;

use molecule_api::middleware::validation::{Schema, ValidationIssue, coerce_number};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use uuid::{Uuid, Variant};

use crate::{CreateFlag, CreateRule, FlagQuery, FlagState, FlagType, PatchFlag};

pub(crate) struct CreateSchema;
pub(crate) struct PatchSchema;
pub(crate) struct QuerySchema;
pub(crate) struct RuleSchema;

const FLAG_TYPES: &str = "\"boolean\"|\"multivariate\"|\"string\"|\"number\"";
const FLAG_STATES: &str = "\"on\"|\"off\"|\"killed\"|\"scheduled\"";

impl Schema for CreateSchema {
    type Output = CreateFlag;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let mut fields = Fields::parse(&input)?;
        let project_id = fields.project();
        let key = fields.text("key", true, 1, 120).unwrap_or_default();
        if input.get("key").is_some_and(Value::is_string)
            && (key.is_empty()
                || !key
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-')))
        {
            fields.issue(
                "key",
                "Invalid string: must match pattern /^[a-zA-Z0-9_.-]+$/",
                "invalid_format",
            );
        }
        let payload = CreateFlag {
            project_id,
            key,
            name: fields.text("name", true, 1, 255).unwrap_or_default(),
            description: fields.text("description", false, 0, 2000),
            flag_type: fields.option::<FlagType>("flag_type", FLAG_TYPES),
            default_value: input.get("default_value").cloned(),
            rollout_percentage: fields
                .number("rollout_percentage", 0, Some(100), false)
                .map(|n| n as u8),
            is_enabled: fields.boolean("is_enabled"),
            environment: fields.text("environment", false, 1, 64),
            stale_days: fields
                .number("stale_days", 0, Some(32_767), false)
                .map(|n| n as u16),
        };
        fields.finish(payload)
    }
}

impl Schema for PatchSchema {
    type Output = PatchFlag;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let mut fields = Fields::parse(&input)?;
        let payload = PatchFlag {
            name: fields.text("name", false, 1, 255),
            description: fields.text("description", false, 0, 2000),
            default_value: input.get("default_value").cloned(),
            rollout_percentage: fields
                .number("rollout_percentage", 0, Some(100), false)
                .map(|n| n as u8),
            is_enabled: fields.boolean("is_enabled"),
            state: fields.option::<FlagState>("state", FLAG_STATES),
            environment: fields.text("environment", false, 1, 64),
            stale_days: fields
                .number("stale_days", 0, Some(32_767), false)
                .map(|n| n as u16),
        };
        fields.finish(payload)
    }
}

impl Schema for QuerySchema {
    type Output = FlagQuery;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let mut fields = Fields::parse(&input)?;
        let defaults = FlagQuery::default();
        let page = fields
            .number("page", 1, Some(u64::from(u32::MAX)), true)
            .and_then(|n| NonZeroU32::new(n as u32))
            .unwrap_or(defaults.page);
        let limit = fields
            .number("limit", 1, Some(200), true)
            .and_then(|n| NonZeroU32::new(n as u32))
            .unwrap_or(defaults.limit);
        let payload = FlagQuery {
            page,
            limit,
            project_id: fields.project(),
            environment: fields.text("environment", false, 1, 64),
            state: fields.option::<FlagState>("state", FLAG_STATES),
        };
        fields.finish(payload)
    }
}

impl Schema for RuleSchema {
    type Output = CreateRule;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let mut fields = Fields::parse(&input)?;
        let payload = CreateRule {
            attribute: fields.text("attribute", true, 1, 120).unwrap_or_default(),
            operator: fields.text("operator", true, 1, 40).unwrap_or_default(),
            value: input.get("value").cloned(),
            serve_value: input.get("serve_value").cloned(),
            priority: fields
                .number("priority", 0, Some(10_000), false)
                .map(|n| n as u16),
            description: fields.text("description", false, 0, 2000),
        };
        fields.finish(payload)
    }
}

struct Fields<'a> {
    values: &'a Map<String, Value>,
    issues: Vec<ValidationIssue>,
}

impl<'a> Fields<'a> {
    fn parse(value: &'a Value) -> Result<Self, Vec<ValidationIssue>> {
        let values = value
            .as_object()
            .ok_or_else(|| vec![expected("", "object", Some(value))])?;
        Ok(Self {
            values,
            issues: Vec::new(),
        })
    }

    fn finish<T>(self, output: T) -> Result<T, Vec<ValidationIssue>> {
        if self.issues.is_empty() {
            Ok(output)
        } else {
            Err(self.issues)
        }
    }

    fn issue(&mut self, field: &str, message: impl Into<String>, code: &str) {
        self.issues.push(ValidationIssue::new(field, message, code));
    }

    fn text(&mut self, key: &str, required: bool, min: usize, max: usize) -> Option<String> {
        let value = self.values.get(key);
        if value.is_none() && !required {
            return None;
        }
        let Some(text) = value.and_then(Value::as_str) else {
            self.issues.push(expected(key, "string", value));
            return None;
        };
        let size = text.encode_utf16().count();
        if size < min {
            self.issue(
                key,
                format!("Too small: expected string to have >={min} characters"),
                "too_small",
            );
        } else if size > max {
            self.issue(
                key,
                format!("Too big: expected string to have <={max} characters"),
                "too_big",
            );
        }
        Some(text.to_owned())
    }

    fn project(&mut self) -> Option<Uuid> {
        let value = self.values.get("project_id")?;
        let Some(id) = value.as_str() else {
            self.issues
                .push(expected("project_id", "string", Some(value)));
            return None;
        };
        let valid = (id.len() == 36)
            .then(|| Uuid::parse_str(id).ok())
            .flatten()
            .filter(|id| {
                id.is_nil()
                    || id.is_max()
                    || (id.get_variant() == Variant::RFC4122
                        && (1..=8).contains(&id.get_version_num()))
            });
        if valid.is_none() {
            self.issue("project_id", "Invalid UUID", "invalid_format");
        }
        valid
    }

    fn boolean(&mut self, key: &str) -> Option<bool> {
        let value = self.values.get(key)?;
        let result = value.as_bool();
        if result.is_none() {
            self.issues.push(expected(key, "boolean", Some(value)));
        }
        result
    }

    fn option<T: DeserializeOwned>(&mut self, key: &str, options: &str) -> Option<T> {
        let value = self.values.get(key)?;
        match serde_json::from_value(value.clone()) {
            Ok(value) => Some(value),
            Err(_) => {
                self.issue(
                    key,
                    format!("Invalid option: expected one of {options}"),
                    "invalid_value",
                );
                None
            }
        }
    }

    fn number(&mut self, key: &str, min: u64, max: Option<u64>, coerce: bool) -> Option<u64> {
        let value = self.values.get(key)?;
        let number = if coerce {
            coerce_number(value)
        } else if let Some(number) = value.as_f64() {
            number
        } else {
            self.issues.push(expected(key, "number", Some(value)));
            return None;
        };
        let invalid = match number {
            number if number.is_nan() => Some("Invalid input: expected number, received NaN"),
            f64::INFINITY => Some("Invalid input: expected number, received Infinity"),
            f64::NEG_INFINITY => Some("Invalid input: expected number, received -Infinity"),
            number if number.fract() != 0.0 => Some("Invalid input: expected int, received number"),
            _ => None,
        };
        if let Some(message) = invalid {
            self.issue(key, message, "invalid_type");
            return None;
        }
        let initial = self.issues.len();
        if number > 9_007_199_254_740_991.0 {
            self.issue(
                key,
                "Too big: expected int to be <=9007199254740991",
                "too_big",
            );
        } else if number < -9_007_199_254_740_991.0 {
            self.issue(
                key,
                "Too small: expected int to be >=-9007199254740991",
                "too_small",
            );
        }
        if number < min as f64 {
            self.issue(
                key,
                format!("Too small: expected number to be >={min}"),
                "too_small",
            );
        } else if let Some(max) = max.filter(|&max| number > max as f64) {
            self.issue(
                key,
                format!("Too big: expected number to be <={max}"),
                "too_big",
            );
        }
        (self.issues.len() == initial).then_some(number as u64)
    }
}

fn expected(field: &str, expected: &str, value: Option<&Value>) -> ValidationIssue {
    let actual = match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::String(_)) => "string",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::Object(_)) => "object",
        Some(Value::Array(_)) => "array",
    };
    ValidationIssue::new(
        field,
        format!("Invalid input: expected {expected}, received {actual}"),
        "invalid_type",
    )
}
