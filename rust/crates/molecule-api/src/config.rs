//! Typed configuration reads, optional validation and redacted raw values.

use std::{collections::BTreeMap, error::Error, fmt};

use fancy_regex::RegexBuilder;
use regex_lite::Regex;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;

use crate::{
    bond::{Category, MissingBond, Registry},
    secrets::SecretValue,
};

pub const CONFIG: Category<dyn ConfigProvider> = Category::new("config");

/// Evaluate a configuration pattern with bounded support for lookarounds and backreferences.
pub fn matches_pattern(pattern: &str, value: &str) -> Option<bool> {
    if let Ok(regex) = Regex::new(pattern) {
        return Some(regex.is_match(value));
    }
    RegexBuilder::new(pattern)
        .backtrack_limit(100_000)
        .delegate_size_limit(256 * 1024)
        .build()
        .ok()?
        .is_match(value)
        .ok()
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    String,
    Number,
    Boolean,
    Json,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Schema {
    pub key: String,
    pub description: Option<String>,
    #[serde(rename = "type")]
    pub kind: Option<Kind>,
    #[serde(default)]
    pub required: bool,
    #[serde(rename = "default")]
    pub default_value: Option<Value>,
    #[serde(default)]
    pub secret: bool,
    pub pattern: Option<String>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    #[serde(rename = "enum")]
    pub allowed: Option<Vec<Value>>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ValidationIssue {
    pub key: String,
    pub message: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Validation {
    pub valid: bool,
    pub errors: Vec<ValidationIssue>,
    pub warnings: Vec<ValidationIssue>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum ConfigError {
    MissingProvider(MissingBond),
    MissingValue(String),
    InvalidPattern(String),
    InvalidOverride,
    Unsupported,
}

impl fmt::Display for ConfigError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider(error) => error.fmt(out),
            Self::MissingValue(key) => write!(out, "Required configuration '{key}' is not set."),
            Self::InvalidPattern(key) => write!(
                out,
                "Configuration '{key}' has an invalid validation pattern."
            ),
            Self::InvalidOverride => out.write_str("Invalid configuration override."),
            Self::Unsupported => {
                out.write_str("Current configuration provider does not support this operation.")
            }
        }
    }
}

impl Error for ConfigError {}

pub type Values = BTreeMap<String, SecretValue>;

pub trait ConfigProvider: Send + Sync {
    fn get(&self, key: &str) -> Option<SecretValue>;
    fn get_all(&self) -> Values;

    fn required(&self, key: &str) -> Result<SecretValue, ConfigError> {
        self.get(key)
            .ok_or_else(|| ConfigError::MissingValue(key.to_owned()))
    }

    fn has(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    fn set(&self, _key: &str, _value: &Value) -> Result<(), ConfigError> {
        Err(ConfigError::Unsupported)
    }

    fn validate(&self, _schema: &[Schema]) -> Result<Validation, ConfigError> {
        Err(ConfigError::Unsupported)
    }
}

/// A typed snapshot of the provider binding with late value resolution.
pub struct Config(std::sync::Arc<dyn ConfigProvider>);

impl Config {
    /// Check the application registry for a configuration provider.
    pub fn is_bonded(registry: &Registry) -> bool {
        registry.get(CONFIG).is_some()
    }

    pub fn from_registry(registry: &Registry) -> Result<Self, ConfigError> {
        registry
            .require(CONFIG)
            .map(Self)
            .map_err(ConfigError::MissingProvider)
    }

    pub fn get(&self, key: &str, default: Option<SecretValue>) -> Option<SecretValue> {
        self.0.get(key).or(default)
    }

    pub fn required(&self, key: &str) -> Result<SecretValue, ConfigError> {
        self.0.required(key)
    }

    pub fn number(&self, key: &str, default: Option<f64>) -> Option<f64> {
        self.0
            .get(key)
            .and_then(|value| parse_number(value.expose()))
            .or(default)
    }

    pub fn boolean(&self, key: &str, default: Option<bool>) -> Option<bool> {
        self.0
            .get(key)
            .map(|value| {
                matches!(
                    value.expose().to_ascii_lowercase().as_str(),
                    "true" | "1" | "yes"
                )
            })
            .or(default)
    }

    pub fn json<T: DeserializeOwned>(&self, key: &str, default: Option<T>) -> Option<T> {
        self.0
            .get(key)
            .and_then(|value| serde_json::from_str(value.expose()).ok())
            .or(default)
    }

    pub fn has(&self, key: &str) -> bool {
        self.0.has(key)
    }

    pub fn values(&self) -> Values {
        self.0.get_all()
    }

    pub fn set(&self, key: &str, value: &Value) -> Result<(), ConfigError> {
        self.0.set(key, value)
    }

    pub fn validate(&self, schema: &[Schema]) -> Result<Validation, ConfigError> {
        self.0.validate(schema)
    }
}

/// Convert the values accepted by JavaScript's Number on configuration strings.
pub fn parse_number(value: &str) -> Option<f64> {
    let value =
        value.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{0085}'));
    match value {
        "" => return Some(0.0),
        "Infinity" | "+Infinity" => return Some(f64::INFINITY),
        "-Infinity" => return Some(f64::NEG_INFINITY),
        _ => {}
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = value.strip_prefix(prefix) {
            if digits.is_empty() {
                return None;
            }
            return digits.chars().try_fold(0_f64, |number, digit| {
                digit
                    .to_digit(radix)
                    .map(|digit| number * f64::from(radix) + f64::from(digit))
            });
        }
    }
    if !value
        .bytes()
        .all(|byte| matches!(byte, b'0'..=b'9' | b'.' | b'+' | b'-' | b'e' | b'E'))
    {
        return None;
    }
    value.parse().ok()
}
