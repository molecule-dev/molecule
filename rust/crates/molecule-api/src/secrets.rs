//! Explicit secret access and value-free configuration reports.

use std::collections::BTreeMap;
use std::fmt;
use std::process::Command;
use std::sync::RwLock;

use async_trait::async_trait;
use indexmap::IndexMap;
use regex_lite::Regex;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::bond::{Category, Registry};
use crate::http::HttpError;
use crate::logger::{Console, Entry, LOGGER, Level, Logger};

pub const SECRETS: Category<dyn SecretsProvider> = Category::new("secrets");

/// The secret value is available only through explicit exposure and cannot be serialized.
#[derive(Clone)]
pub struct SecretValue(String);

impl SecretValue {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SecretValue {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("[REDACTED]")
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SecretError {
    Http(HttpError),
    Missing(String),
    Unsupported,
}

impl From<HttpError> for SecretError {
    fn from(error: HttpError) -> Self {
        Self::Http(error)
    }
}

impl fmt::Display for SecretError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Http(error) => error.fmt(out),
            Self::Missing(name) => write!(out, "required secret '{name}' is not set"),
            Self::Unsupported => out.write_str("the provider does not support this operation"),
        }
    }
}

impl std::error::Error for SecretError {}

/// Actionable provider configuration failure containing only public configuration metadata.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ConfigNotConfigured {
    key: &'static str,
    capability: Option<&'static str>,
}

impl ConfigNotConfigured {
    pub const fn new(key: &'static str, capability: Option<&'static str>) -> Self {
        Self { key, capability }
    }

    pub fn describe(self, definitions: &Definitions) -> String {
        let mut message = self.to_string();
        if let Some(definition) = definitions.get(self.key) {
            if !definition.description.is_empty() {
                message.push(' ');
                message.push_str(&definition.description);
            }
            if let Some(url) = definition.help_url.filter(|url| !url.is_empty()) {
                message.push_str(" Get it at ");
                message.push_str(&url);
                message.push_str(" and add it to api/.env.");
            }
        }
        message
    }
}

impl fmt::Display for ConfigNotConfigured {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{} is not set", self.key)?;
        if let Some(capability) = self.capability.filter(|name| !name.is_empty()) {
            write!(formatter, " — {capability} is disabled")?;
        }
        formatter.write_str(".")
    }
}

impl std::error::Error for ConfigNotConfigured {}

pub type SecretValues = BTreeMap<String, Option<SecretValue>>;

#[async_trait]
pub trait SecretsProvider: Send + Sync {
    fn name(&self) -> &'static str;
    async fn get_many(&self, keys: &[String]) -> Result<SecretValues, SecretError>;

    async fn get(&self, key: &str) -> Result<Option<SecretValue>, SecretError> {
        Ok(self
            .get_many(&[key.to_owned()])
            .await?
            .remove(key)
            .flatten())
    }

    async fn is_available(&self) -> bool;

    async fn set(&self, _key: &str, _value: &SecretValue) -> Result<(), SecretError> {
        Err(SecretError::Unsupported)
    }
    async fn delete(&self, _key: &str) -> Result<(), SecretError> {
        Err(SecretError::Unsupported)
    }
}

#[derive(Clone, Debug)]
pub struct Definition {
    pub key: String,
    pub description: String,
    pub required: bool,
    pub help_url: Option<String>,
    pub pattern: Option<String>,
    pub example: Option<String>,
    pub default: Option<SecretValue>,
}

impl Definition {
    pub fn required(name: impl Into<String>, description: impl Into<String>) -> Self {
        Self {
            key: name.into(),
            description: description.into(),
            required: true,
            help_url: None,
            pattern: None,
            example: None,
            default: None,
        }
    }
}

pub struct Definitions(RwLock<IndexMap<String, Definition>>);

impl Default for Definitions {
    fn default() -> Self {
        let registry = Self(RwLock::new(IndexMap::new()));
        registry.register(Definition::required(
            "JWT_PRIVATE_KEY",
            "RSA private key (PEM) for signing JWTs.",
        ));
        registry.register(Definition::required(
            "JWT_PUBLIC_KEY",
            "RSA public key (PEM) for verifying JWTs.",
        ));
        for (key, description, value) in [
            ("NODE_ENV", "Node.js environment", "development"),
            ("PORT", "Server port", "3000"),
        ] {
            let mut definition = Definition::required(key, description);
            definition.default = Some(SecretValue::new(value));
            registry.register(definition);
        }
        for (key, description) in [
            ("APP_URL", "Public URL of the application"),
            ("APP_ORIGIN", "Application origin URL"),
            ("SITE_ORIGIN", "Marketing site origin URL"),
            ("APP_URL_SCHEME", "Custom URL scheme for mobile apps"),
        ] {
            let mut definition = Definition::required(key, description);
            definition.required = false;
            registry.register(definition);
        }
        registry
    }
}

impl Definitions {
    pub fn register(&self, definition: Definition) {
        self.0
            .write()
            .expect("secret definition registry lock poisoned")
            .insert(definition.key.clone(), definition);
    }

    pub fn get(&self, key: &str) -> Option<Definition> {
        self.0
            .read()
            .expect("secret definition registry lock poisoned")
            .get(key)
            .cloned()
    }

    pub fn all(&self) -> Vec<Definition> {
        self.0
            .read()
            .expect("secret definition registry lock poisoned")
            .values()
            .cloned()
            .collect()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConfigStatus {
    Set,
    Default,
    Missing,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigEntry {
    pub key: String,
    pub status: ConfigStatus,
    pub required: bool,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub help_url: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigReport {
    pub ok: bool,
    pub entries: Vec<ConfigEntry>,
    pub missing_required: Vec<ConfigEntry>,
    pub missing_optional: Vec<ConfigEntry>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Validation {
    pub key: String,
    pub valid: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn environment(key: &str) -> Option<SecretValue> {
    std::env::var(key).ok().map(SecretValue::new)
}

pub async fn get(registry: &Registry, key: &str) -> Result<Option<SecretValue>, SecretError> {
    if let Some(provider) = registry.get(SECRETS) {
        return provider.get(key).await;
    }
    Ok(environment(key))
}

pub async fn get_many(registry: &Registry, keys: &[String]) -> Result<SecretValues, SecretError> {
    if let Some(provider) = registry.get(SECRETS) {
        return provider.get_many(keys).await;
    }
    Ok(keys
        .iter()
        .map(|name| (name.clone(), environment(name)))
        .collect())
}

pub async fn get_required(registry: &Registry, key: &str) -> Result<SecretValue, SecretError> {
    get(registry, key)
        .await?
        .filter(|value| !value.expose().is_empty())
        .ok_or_else(|| SecretError::Missing(key.to_owned()))
}

/// Resolve declared secrets for a child process without mutating the parent process environment.
pub async fn sync_to_command(
    registry: &Registry,
    command: &mut Command,
    keys: &[String],
) -> Result<(), SecretError> {
    let secrets = get_many(registry, keys).await?;
    command.envs(
        secrets
            .iter()
            .filter_map(|(name, value)| Some((name, value.as_ref()?.expose()))),
    );
    Ok(())
}

pub async fn validate(
    registry: &Registry,
    definitions: &[Definition],
) -> Result<Vec<Validation>, SecretError> {
    let mut results = Vec::with_capacity(definitions.len());
    for definition in definitions {
        let value = get(registry, &definition.key)
            .await?
            .filter(|value| !value.expose().is_empty());
        let mut error = None;
        if definition.required && value.is_none() {
            error = Some(format!("Required secret '{}' is not set", definition.key));
        }
        if let (Some(value), Some(pattern)) = (&value, &definition.pattern) {
            let pattern = Regex::new(pattern).map_err(|_| HttpError::InvalidConfiguration)?;
            if !pattern.is_match(value.expose()) {
                error = Some(format!(
                    "Secret '{}' does not match expected pattern",
                    definition.key
                ));
            }
        }
        results.push(Validation {
            key: definition.key.clone(),
            valid: error.is_none(),
            value: value.as_ref().map(|_| "***"),
            error,
        });
    }
    Ok(results)
}

/// Report only presence and declared metadata, even when the provider returns real values.
pub async fn config_report(
    registry: &Registry,
    definitions: &Definitions,
    keys: Option<&[String]>,
) -> ConfigReport {
    let selected = keys.map_or_else(
        || definitions.all(),
        |keys| keys.iter().filter_map(|key| definitions.get(key)).collect(),
    );
    let mut entries = Vec::with_capacity(selected.len());
    for definition in selected {
        // A report can fall back to environment metadata even when the provider is offline.
        let value = match get(registry, &definition.key).await {
            Ok(value) => value.or_else(|| environment(&definition.key)),
            Err(error) => {
                let fields =
                    Map::from_iter([("error".to_owned(), Value::String(error.to_string()))]);
                let event = Entry {
                    level: Level::Debug,
                    message: "Secret configuration report used the process environment after a provider lookup failed.",
                    fields: &fields,
                };
                if let Some(logger) = registry.get(LOGGER) {
                    logger.emit(event);
                } else {
                    Console.emit(event);
                }
                environment(&definition.key)
            }
        };
        let status = if value.is_some_and(|value| !value.expose().is_empty()) {
            ConfigStatus::Set
        } else if definition.default.is_some() {
            ConfigStatus::Default
        } else {
            ConfigStatus::Missing
        };
        entries.push(ConfigEntry {
            key: definition.key,
            status,
            required: definition.required,
            description: definition.description,
            help_url: definition.help_url,
        });
    }
    let (missing_required, missing_optional): (Vec<_>, Vec<_>) = entries
        .iter()
        .filter(|entry| entry.status == ConfigStatus::Missing)
        .cloned()
        .partition(|entry| entry.required);
    ConfigReport {
        ok: missing_required.is_empty(),
        entries,
        missing_required,
        missing_optional,
    }
}
