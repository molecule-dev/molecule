//! Explicit secret access and value-free configuration reports.

mod provision;

pub use provision::{
    ProvisionOptions, Provisioned, Provisioners, SERVICE_PROVISIONERS, ServiceHealth,
    ServiceProvisioner,
};

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fmt;
use std::process::Command;
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use indexmap::IndexMap;
use regex_lite::Regex;
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::bond::{AlreadyBonded, Category, Registry};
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

    /// Resolve values for child process startup. Providers can opt into a separate flow.
    async fn child_environment(&self, keys: &[String]) -> Result<SecretValues, SecretError> {
        self.get_many(keys).await
    }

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
            "RSA private key (PEM) for signing JWTs. Generate with: openssl genpkey -algorithm RSA -out private.pem -pkeyopt rsa_keygen_bits:2048",
        ));
        registry.register(Definition::required(
            "JWT_PUBLIC_KEY",
            "RSA public key (PEM) for verifying JWTs. Derive from the private key with: openssl rsa -pubout -in private.pem -out public.pem",
        ));
        for (key, description, value, example) in [
            (
                "NODE_ENV",
                "Node.js environment",
                "development",
                "production",
            ),
            ("PORT", "Server port", "3000", "3000"),
        ] {
            let mut definition = Definition::required(key, description);
            definition.default = Some(SecretValue::new(value));
            definition.example = Some(example.to_owned());
            registry.register(definition);
        }
        for (key, description, example) in [
            (
                "APP_URL",
                "Public URL of the application",
                Some("https://myapp.com"),
            ),
            ("APP_ORIGIN", "Application origin URL", None),
            ("SITE_ORIGIN", "Marketing site origin URL", None),
            ("APP_URL_SCHEME", "Custom URL scheme for mobile apps", None),
        ] {
            let mut definition = Definition::required(key, description);
            definition.required = false;
            definition.example = example.map(str::to_owned);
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

    pub fn register_many(&self, definitions: impl IntoIterator<Item = Definition>) {
        for definition in definitions {
            self.register(definition);
        }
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

    pub fn get_many(&self, keys: &[String]) -> Vec<Definition> {
        let definitions = self
            .0
            .read()
            .expect("secret definition registry lock poisoned");
        keys.iter()
            .filter_map(|key| definitions.get(key).cloned())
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

pub fn set_provider(
    registry: &Registry,
    provider: Arc<dyn SecretsProvider>,
) -> Result<(), AlreadyBonded> {
    registry.register(SECRETS, provider).map(|_| ())
}

/// Replace the provider for this application, including future startup resolutions.
pub fn replace_provider(
    registry: &Registry,
    provider: Arc<dyn SecretsProvider>,
) -> Option<Arc<dyn SecretsProvider>> {
    registry.bond(SECRETS, provider)
}

pub fn provider(registry: &Registry) -> Option<Arc<dyn SecretsProvider>> {
    registry.get(SECRETS)
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.is_bonded(SECRETS)
}

pub async fn get(registry: &Registry, key: &str) -> Result<Option<SecretValue>, SecretError> {
    if let Some(provider) = provider(registry) {
        return provider.get(key).await;
    }
    Ok(environment(key))
}

pub async fn get_many(registry: &Registry, keys: &[String]) -> Result<SecretValues, SecretError> {
    if keys.is_empty() {
        return Ok(SecretValues::new());
    }
    if let Some(provider) = provider(registry) {
        let mut values = provider.get_many(keys).await?;
        let mut scoped = SecretValues::new();
        for key in keys {
            scoped
                .entry(key.clone())
                .or_insert_with(|| values.remove(key).flatten());
        }
        return Ok(scoped);
    }
    Ok(environment_values(keys))
}

fn environment_values(keys: &[String]) -> SecretValues {
    keys.iter()
        .map(|name| (name.clone(), environment(name)))
        .collect()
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
    if !keys.is_empty() {
        let secrets = match provider(registry) {
            Some(provider) => provider.child_environment(keys).await?,
            None => environment_values(keys),
        };
        command.envs(
            keys.iter()
                .filter_map(|key| Some((key, secrets.get(key)?.as_ref()?.expose()))),
        );
    }
    Ok(())
}

/// Resolve the configured startup keys into a child command's private environment.
pub async fn resolve_all_to_command(
    registry: &Registry,
    definitions: &Definitions,
    command: &mut Command,
    keys: Option<&[String]>,
) -> Result<(), SecretError> {
    let selected = startup_keys(definitions, keys);
    sync_to_command(registry, command, &selected).await
}

/// Resolve explicitly requested keys, or all registered definitions, in a single provider call.
pub async fn resolve_all(
    registry: &Registry,
    definitions: &Definitions,
    keys: Option<&[String]>,
) -> Result<SecretValues, SecretError> {
    let selected = startup_keys(definitions, keys);
    get_many(registry, &selected).await
}

fn startup_keys<'a>(definitions: &Definitions, keys: Option<&'a [String]>) -> Cow<'a, [String]> {
    keys.map_or_else(
        || {
            Cow::Owned(
                definitions
                    .all()
                    .into_iter()
                    .map(|definition| definition.key)
                    .collect(),
            )
        },
        Cow::Borrowed,
    )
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

pub async fn is_configured(
    registry: &Registry,
    definitions: &[Definition],
) -> Result<bool, SecretError> {
    Ok(validate(registry, definitions)
        .await?
        .iter()
        .all(|validation| validation.valid))
}

/// Report only presence and declared metadata, even when the provider returns real values.
pub async fn config_report(
    registry: &Registry,
    definitions: &Definitions,
    keys: Option<&[String]>,
) -> ConfigReport {
    let selected = keys.map_or_else(|| definitions.all(), |keys| definitions.get_many(keys));
    let mut entries = Vec::with_capacity(selected.len());
    for definition in selected {
        // A report can fall back to environment metadata even when the provider is offline.
        let value = match get(registry, &definition.key).await {
            Ok(value) => value
                .filter(|value| !value.expose().is_empty())
                .or_else(|| environment(&definition.key)),
            Err(error) => {
                let kind = match error {
                    SecretError::Http(_) => "provider_http_failure",
                    SecretError::Missing(_) => "missing",
                    SecretError::Unsupported => "unsupported",
                };
                let fields = Map::from_iter([("kind".to_owned(), Value::String(kind.to_owned()))]);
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

/// Emit configuration presence and declared setup metadata without looking up secret values.
pub fn log_config_report(registry: &Registry, report: ConfigReport) -> ConfigReport {
    let console = Console;
    let bonded = registry.get(LOGGER);
    let logger = bonded.as_deref().unwrap_or(&console);
    for entry in &report.missing_required {
        let mut fields = Map::from_iter([
            ("key".to_owned(), json!(entry.key)),
            ("description".to_owned(), json!(entry.description)),
        ]);
        if let Some(url) = &entry.help_url {
            fields.insert("helpUrl".to_owned(), json!(url));
        }
        logger.emit(Entry {
            level: Level::Warn,
            message: "Required secret is not set.",
            fields: &fields,
        });
    }
    if !report.missing_optional.is_empty() {
        let keys = report
            .missing_optional
            .iter()
            .map(|entry| &entry.key)
            .collect::<Vec<_>>();
        let fields = Map::from_iter([("keys".to_owned(), json!(keys))]);
        logger.emit(Entry {
            level: Level::Info,
            message: "Optional secrets are not set.",
            fields: &fields,
        });
    }
    let fields = Map::from_iter([
        (
            "configured".to_owned(),
            json!(
                report
                    .entries
                    .len()
                    .saturating_sub(report.missing_required.len())
            ),
        ),
        ("total".to_owned(), json!(report.entries.len())),
        (
            "requiredMissing".to_owned(),
            json!(report.missing_required.len()),
        ),
    ]);
    logger.emit(Entry {
        level: Level::Info,
        message: "Secret configuration report.",
        fields: &fields,
    });
    report
}
