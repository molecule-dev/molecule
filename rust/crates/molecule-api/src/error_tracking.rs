//! Optional error reporting with provider-independent event data.

use std::{collections::BTreeMap, fmt, time::Duration};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::{Category, Registry};
use crate::logger::{Console, Entry, LOGGER, Level, Logger};

pub const ERROR_TRACKING: Category<dyn ErrorTrackingProvider> = Category::new("error-tracking");

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Fatal,
    Error,
    Warning,
    #[default]
    Info,
    Debug,
}

impl From<Severity> for Level {
    fn from(level: Severity) -> Self {
        match level {
            Severity::Fatal | Severity::Error => Self::Error,
            Severity::Warning => Self::Warn,
            Severity::Info => Self::Info,
            Severity::Debug => Self::Debug,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ip_address: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Header {
    Single(String),
    Multiple(Vec<String>),
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Tag {
    Text(String),
    Number(serde_json::Number),
    Flag(bool),
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct RequestContext {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, Header>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<Map<String, Value>>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Context {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<BTreeMap<String, Tag>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<User>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request: Option<RequestContext>,
}

impl Context {
    /// Remove commonly credential-bearing fields before an event leaves the runtime.
    pub fn sanitized(&self) -> Self {
        let mut context = self.clone();
        if let Some(tags) = &mut context.tags {
            tags.retain(|name, _| !credential_field(name));
        }
        if let Some(extra) = &mut context.extra {
            sanitize_fields(extra);
        }
        if let Some(request) = &mut context.request {
            if let Some(headers) = &mut request.headers {
                headers.retain(|name, _| !credential_field(name));
            }
            if let Some(query) = &mut request.query {
                sanitize_fields(query);
            }
            if let Some(url) = &mut request.url {
                *url = sanitize_request_url(url);
            }
        }
        context
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TrackingError {
    Unavailable,
    BufferFull,
}

impl fmt::Display for TrackingError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Unavailable => "error tracking destination unavailable",
            Self::BufferFull => "error tracking buffer is full",
        })
    }
}

impl std::error::Error for TrackingError {}

#[async_trait]
pub trait ErrorTrackingProvider: Send + Sync {
    fn capture_exception(
        &self,
        error: &Value,
        context: Option<&Context>,
    ) -> Result<Option<String>, TrackingError>;
    fn capture_message(
        &self,
        message: &str,
        level: Severity,
        context: Option<&Context>,
    ) -> Result<Option<String>, TrackingError>;

    fn set_user(&self, _user: Option<User>) -> Result<(), TrackingError> {
        Ok(())
    }

    async fn flush(&self, _timeout: Option<Duration>) -> Result<bool, TrackingError> {
        Ok(true)
    }
}

pub fn capture_exception(
    registry: &Registry,
    error: &Value,
    context: Option<&Context>,
) -> Option<String> {
    let provider = registry.get(ERROR_TRACKING)?;
    let context = context.map(Context::sanitized);
    match provider.capture_exception(&sanitized_data(error), context.as_ref()) {
        Ok(id) => id,
        Err(_) => {
            warn(
                registry,
                "error-tracking: captureException failed; report was not delivered",
            );
            None
        }
    }
}

pub fn capture_message(
    registry: &Registry,
    message: &str,
    level: Severity,
    context: Option<&Context>,
) -> Option<String> {
    let provider = registry.get(ERROR_TRACKING)?;
    let context = context.map(Context::sanitized);
    match provider.capture_message(message, level, context.as_ref()) {
        Ok(id) => id,
        Err(_) => {
            warn(
                registry,
                "error-tracking: captureMessage failed; report was not delivered",
            );
            None
        }
    }
}

pub fn set_user(registry: &Registry, user: Option<User>) {
    if registry
        .get(ERROR_TRACKING)
        .is_some_and(|provider| provider.set_user(user).is_err())
    {
        warn(
            registry,
            "error-tracking: setUser failed; user scoping was not applied",
        );
    }
}

pub async fn flush(registry: &Registry, timeout: Option<Duration>) -> bool {
    let Some(provider) = registry.get(ERROR_TRACKING) else {
        return true;
    };
    match provider.flush(timeout).await {
        Ok(flushed) => flushed,
        Err(_) => {
            warn(
                registry,
                "error-tracking: flush failed; buffered reports may be lost",
            );
            false
        }
    }
}

fn warn(registry: &Registry, message: &str) {
    let fields = Map::new();
    let event = Entry {
        level: Level::Warn,
        message,
        fields: &fields,
    };
    if let Some(logger) = registry.get(LOGGER) {
        logger.emit(event);
    } else {
        Console.emit(event);
    }
}

fn credential_field(name: &str) -> bool {
    let name = name.to_ascii_lowercase().replace('-', "_");
    matches!(
        name.as_str(),
        "authorization"
            | "proxy_authorization"
            | "cookie"
            | "set_cookie"
            | "password"
            | "secret"
            | "session"
            | "sessionid"
            | "session_id"
            | "code"
            | "code_verifier"
            | "signature"
            | "access_token"
            | "refresh_token"
            | "id_token"
            | "token"
            | "x_api_key"
            | "api_key"
            | "apikey"
            | "client_secret"
    )
}

/// Redact credential-bearing keys in arbitrary structured capture data.
pub fn sanitized_data(value: &Value) -> Value {
    let mut value = value.clone();
    sanitize_value(&mut value);
    value
}

fn sanitize_fields(fields: &mut Map<String, Value>) {
    fields.retain(|key, value| {
        if credential_field(key) {
            return false;
        }
        sanitize_value(value);
        true
    });
}

fn sanitize_value(value: &mut Value) {
    match value {
        Value::Object(fields) => sanitize_fields(fields),
        Value::Array(values) => values.iter_mut().for_each(sanitize_value),
        _ => {}
    }
}

fn sanitize_request_url(raw: &str) -> String {
    let raw = raw.split('#').next().unwrap_or_default();
    let (path, query) = raw.split_once('?').unwrap_or((raw, ""));
    let path = if let Ok(mut absolute) = url::Url::parse(path) {
        let _ = absolute.set_username("");
        let _ = absolute.set_password(None);
        absolute.to_string()
    } else {
        path.to_owned()
    };
    let filtered = query
        .split('&')
        .filter(|item| {
            !item.is_empty()
                && url::form_urlencoded::parse(item.as_bytes())
                    .next()
                    .is_some_and(|(name, _)| !credential_field(&name))
        })
        .collect::<Vec<_>>()
        .join("&");
    if filtered.is_empty() {
        path
    } else {
        format!("{path}?{filtered}")
    }
}
