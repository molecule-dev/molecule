//! Process environment configuration with scoped, concurrency-safe overrides.

use std::{collections::BTreeMap, process::Command, sync::RwLock};

use molecule_api::{
    config::{
        ConfigError, ConfigProvider, Kind, Schema, Validation, ValidationIssue, Values,
        parse_number,
    },
    secrets::SecretValue,
};
use regex_lite::Regex;
use serde_json::Value;

#[derive(Default)]
pub struct Env {
    overrides: RwLock<Values>,
}

impl Env {
    /// Apply explicitly configured overrides when starting a child process.
    /// Thread-safe reads of the current application never mutate the OS environment.
    pub fn apply_to(&self, command: &mut Command) {
        let overrides = self
            .overrides
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        command.envs(overrides.iter().map(|(key, value)| (key, value.expose())));
    }
}

fn string(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        Value::Array(values) => values
            .iter()
            .map(|value| {
                if value.is_null() {
                    String::new()
                } else {
                    string(value)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
        value => value.to_string(),
    }
}

impl ConfigProvider for Env {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.overrides
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(key)
            .cloned()
            .or_else(|| std::env::var(key).ok().map(SecretValue::new))
    }

    fn get_all(&self) -> Values {
        let mut values: BTreeMap<_, _> = std::env::vars_os()
            .filter_map(|(key, value)| {
                Some((
                    key.into_string().ok()?,
                    SecretValue::new(value.into_string().ok()?),
                ))
            })
            .collect();
        values.extend(
            self.overrides
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone(),
        );
        values
    }

    fn set(&self, key: &str, value: &Value) -> Result<(), ConfigError> {
        let value = string(value);
        if key.is_empty() || key.contains(['=', '\0']) || value.contains('\0') {
            return Err(ConfigError::InvalidOverride);
        }
        self.overrides
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(key.to_owned(), SecretValue::new(value));
        Ok(())
    }

    fn validate(&self, schema: &[Schema]) -> Result<Validation, ConfigError> {
        let mut errors = Vec::new();
        for field in schema {
            let key = &field.key;
            let mut issue = |message| {
                errors.push(ValidationIssue {
                    key: key.clone(),
                    message,
                })
            };
            let Some(value) = self.get(key) else {
                if field.required {
                    issue(ConfigError::MissingValue(key.clone()).to_string());
                }
                continue;
            };
            let value = value.expose();
            match field.kind {
                Some(Kind::Number) => {
                    if let Some(number) = parse_number(value) {
                        if let Some(minimum) = field.min.filter(|minimum| number < *minimum) {
                            issue(format!("Configuration '{key}' must be at least {minimum}."));
                        }
                        if let Some(maximum) = field.max.filter(|maximum| number > *maximum) {
                            issue(format!("Configuration '{key}' must be at most {maximum}."));
                        }
                    } else {
                        issue(format!("Configuration '{key}' must be a number."));
                    }
                }
                Some(Kind::Boolean)
                    if !matches!(
                        value.to_ascii_lowercase().as_str(),
                        "true" | "false" | "1" | "0"
                    ) =>
                {
                    issue(format!(
                        "Configuration '{key}' must be a boolean (true/false/1/0)."
                    ))
                }
                Some(Kind::Json) if serde_json::from_str::<Value>(value).is_err() => {
                    issue(format!("Configuration '{key}' must be valid JSON."));
                }
                _ => {}
            }
            if let Some(pattern) = field
                .pattern
                .as_deref()
                .filter(|pattern| !pattern.is_empty())
            {
                let regex =
                    Regex::new(pattern).map_err(|_| ConfigError::InvalidPattern(key.clone()))?;
                if !regex.is_match(value) {
                    let display = if field.secret { "[REDACTED]" } else { pattern };
                    issue(format!(
                        "Configuration '{key}' does not match pattern '{display}'."
                    ));
                }
            }
            if let Some(allowed) = &field.allowed {
                if !allowed
                    .iter()
                    .any(|allowed| allowed.as_str() == Some(value))
                {
                    let display = if field.secret {
                        "[REDACTED]".to_owned()
                    } else {
                        allowed.iter().map(string).collect::<Vec<_>>().join(", ")
                    };
                    issue(format!("Configuration '{key}' must be one of: {display}."));
                }
            }
        }
        Ok(Validation {
            valid: errors.is_empty(),
            errors,
            warnings: Vec::new(),
        })
    }
}
