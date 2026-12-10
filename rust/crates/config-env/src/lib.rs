//! Process environment configuration with scoped, concurrency-safe overrides.

use std::{
    collections::BTreeMap,
    process::Command,
    sync::{Arc, RwLock, Weak},
};

use fancy_regex::RegexBuilder;
use molecule_api::{
    bond::Registry,
    config::{
        ConfigError, ConfigProvider, Kind, Schema, Validation, ValidationIssue, Values,
        parse_number,
    },
    i18n::{Interpolation, TranslateOptions, interpolate, translate},
    secrets::SecretValue,
};
use regex_lite::Regex;
use serde::de::IgnoredAny;
use serde_json::Value;

#[derive(Default)]
pub struct Env {
    environment: Option<Values>,
    overrides: RwLock<Values>,
    registry: Weak<Registry>,
}

impl Env {
    /// Use only the variables supplied by an application.
    pub fn from_values(environment: Values) -> Result<Self, ConfigError> {
        if !environment
            .iter()
            .all(|(key, value)| valid_entry(key, value.expose()))
        {
            return Err(ConfigError::InvalidOverride);
        }
        Ok(Self {
            environment: Some(environment),
            ..Self::default()
        })
    }

    /// Use the application's current translations for configuration diagnostics.
    pub fn with_registry(mut self, registry: &Arc<Registry>) -> Self {
        self.registry = Arc::downgrade(registry);
        self
    }

    /// Format a typed startup error without exposing configuration values.
    pub fn format_error(&self, error: &ConfigError) -> String {
        match error {
            ConfigError::MissingValue(key) => self.diagnostic(
                "config.error.required",
                "Required configuration '{{key}}' is not set.",
                key,
                None,
            ),
            _ => error.to_string(),
        }
    }

    fn diagnostic(
        &self,
        message: &str,
        fallback: &str,
        key: &str,
        detail: Option<(&str, Interpolation)>,
    ) -> String {
        let mut values = BTreeMap::from([("key".to_owned(), Interpolation::Text(key.to_owned()))]);
        if let Some((name, value)) = detail {
            values.insert(name.to_owned(), value);
        }
        let options = TranslateOptions {
            default_value: Some(fallback),
            ..TranslateOptions::default()
        };
        match self.registry.upgrade() {
            Some(registry) => translate(&registry, message, Some(&values), options),
            None => interpolate(fallback, &values),
        }
    }

    /// Apply application variables to a child process. An explicit environment replaces inheritance.
    pub fn apply_to(&self, command: &mut Command) {
        if let Some(environment) = &self.environment {
            command
                .env_clear()
                .envs(environment.iter().map(|(key, value)| (key, value.expose())));
        }
        let overrides = self
            .overrides
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        command.envs(overrides.iter().map(|(key, value)| (key, value.expose())));
    }
}

fn valid_entry(key: &str, value: &str) -> bool {
    !key.is_empty() && !key.contains(['=', '\0']) && !value.contains('\0')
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
        Value::Number(value) => value
            .as_f64()
            .map_or_else(|| value.to_string(), number_string),
        value => value.to_string(),
    }
}

fn number_string(value: f64) -> String {
    ryu_js::Buffer::new().format(value).to_owned()
}

fn matches_pattern(pattern: &str, value: &str) -> Option<bool> {
    if let Ok(regex) = Regex::new(pattern) {
        return Some(regex.is_match(value));
    }
    // Lookarounds and backreferences require the bounded backtracking engine.
    RegexBuilder::new(pattern)
        .backtrack_limit(100_000)
        .delegate_size_limit(256 * 1024)
        .build()
        .ok()?
        .is_match(value)
        .ok()
}

impl ConfigProvider for Env {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.overrides
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(key)
            .cloned()
            .or_else(|| match &self.environment {
                Some(environment) => environment.get(key).cloned(),
                None => std::env::var(key).ok().map(SecretValue::new),
            })
    }

    fn get_all(&self) -> Values {
        let mut values = self.environment.clone().unwrap_or_else(|| {
            std::env::vars_os()
                .filter_map(|(key, value)| {
                    Some((
                        key.into_string().ok()?,
                        SecretValue::new(value.into_string().ok()?),
                    ))
                })
                .collect::<BTreeMap<_, _>>()
        });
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
        if !valid_entry(key, &value) {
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
            let mut issue = |code, fallback, detail| {
                errors.push(ValidationIssue {
                    key: key.clone(),
                    message: self.diagnostic(code, fallback, key, detail),
                })
            };
            let Some(value) = self.get(key) else {
                if field.required {
                    issue(
                        "config.error.required",
                        "Required configuration '{{key}}' is not set.",
                        None,
                    );
                }
                continue;
            };
            let value = value.expose();
            match field.kind {
                Some(Kind::Number) => {
                    if let Some(number) = parse_number(value) {
                        if let Some(minimum) = field.min.filter(|minimum| number < *minimum) {
                            issue(
                                "config.error.minValue",
                                "Configuration '{{key}}' must be at least {{min}}.",
                                Some(("min", Interpolation::Text(number_string(minimum)))),
                            );
                        }
                        if let Some(maximum) = field.max.filter(|maximum| number > *maximum) {
                            issue(
                                "config.error.maxValue",
                                "Configuration '{{key}}' must be at most {{max}}.",
                                Some(("max", Interpolation::Text(number_string(maximum)))),
                            );
                        }
                    } else {
                        issue(
                            "config.error.mustBeNumber",
                            "Configuration '{{key}}' must be a number.",
                            None,
                        );
                    }
                }
                Some(Kind::Boolean)
                    if !matches!(
                        value.to_ascii_lowercase().as_str(),
                        "true" | "false" | "1" | "0"
                    ) =>
                {
                    issue(
                        "config.error.mustBeBoolean",
                        "Configuration '{{key}}' must be a boolean (true/false/1/0).",
                        None,
                    );
                }
                Some(Kind::Json) if serde_json::from_str::<IgnoredAny>(value).is_err() => {
                    issue(
                        "config.error.mustBeJson",
                        "Configuration '{{key}}' must be valid JSON.",
                        None,
                    );
                }
                _ => {}
            }
            if let Some(pattern) = field
                .pattern
                .as_deref()
                .filter(|pattern| !pattern.is_empty())
            {
                let matches = matches_pattern(pattern, value)
                    .ok_or_else(|| ConfigError::InvalidPattern(key.clone()))?;
                if !matches {
                    let display = if field.secret { "[REDACTED]" } else { pattern };
                    issue(
                        "config.error.patternMismatch",
                        "Configuration '{{key}}' does not match pattern '{{pattern}}'.",
                        Some(("pattern", Interpolation::Text(display.to_owned()))),
                    );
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
                    issue(
                        "config.error.invalidEnum",
                        "Configuration '{{key}}' must be one of: {{values}}.",
                        Some(("values", Interpolation::Text(display))),
                    );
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
