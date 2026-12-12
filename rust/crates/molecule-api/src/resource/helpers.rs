//! Route helpers and tagged error response mapping matching `@molecule/api-resource`.

use std::borrow::Cow;

use axum::http::StatusCode;
use serde_json::{Map, Value};

use crate::{
    bond::Registry,
    logger::{Entry, Level},
};

use super::{Error, ValidationIssue};

/// Default upper bound for list query `limit` parameters (`route-helpers.ts`).
pub const DEFAULT_MAX_LIST_LIMIT: u32 = 100;

/// Metadata for a structured, client-facing error carrying both an HTTP status and a translation key.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TaggedErrorInfo {
    pub status: StatusCode,
    pub error_key: Cow<'static, str>,
    pub message: Option<String>,
}

/// Trait implemented by domain or configuration errors that intentionally map to an HTTP response.
pub trait TaggedError: std::error::Error {
    fn status_code(&self) -> StatusCode;
    fn error_key(&self) -> Cow<'static, str>;
    fn public_message(&self) -> Option<String> {
        let text = self.to_string();
        (!text.trim().is_empty()).then_some(text)
    }

    fn tagged_info(&self) -> TaggedErrorInfo {
        TaggedErrorInfo {
            status: self.status_code(),
            error_key: self.error_key(),
            message: self.public_message(),
        }
    }
}

/// Fallback HTTP status, translation key, and default copy for untagged errors.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ErrorFallback {
    pub status: StatusCode,
    pub error_key: Cow<'static, str>,
    pub message: Cow<'static, str>,
}

impl ErrorFallback {
    pub fn new(
        status: StatusCode,
        error_key: impl Into<Cow<'static, str>>,
        message: impl Into<Cow<'static, str>>,
    ) -> Self {
        Self {
            status,
            error_key: error_key.into(),
            message: message.into(),
        }
    }
}

/// Translate an operation failure into a safe HTTP `Error`, logging tagged errors at `Warn`
/// and untagged errors at `Error`.
///
/// A tagged error requires BOTH a valid status code AND a non-empty `error_key`; status-only
/// third-party library errors are treated as untagged and fall back to `fallback`.
pub fn respond_error(
    bonds: Option<&Registry>,
    tagged: Option<TaggedErrorInfo>,
    log_message: &str,
    fallback: ErrorFallback,
) -> Error {
    if let Some(info) = tagged.filter(|info| !info.error_key.trim().is_empty()) {
        if let Some(bonds) = bonds {
            emit_log(
                bonds,
                Level::Warn,
                log_message,
                [("errorKey", Value::String(info.error_key.to_string()))],
            );
        }
        let message: Cow<'static, str> = info
            .message
            .filter(|msg| !msg.trim().is_empty())
            .map(Cow::Owned)
            .unwrap_or(fallback.message);
        return Error::new(info.status, info.error_key, message).localized(bonds);
    }

    if let Some(bonds) = bonds {
        emit_log(
            bonds,
            Level::Error,
            log_message,
            [("errorKey", Value::String(fallback.error_key.to_string()))],
        );
    }
    Error::new(fallback.status, fallback.error_key, fallback.message).localized(bonds)
}

/// Log an unexpected server error and return a localized HTTP 500 `Error`.
pub fn send_server_error(
    bonds: Option<&Registry>,
    error_key: impl Into<Cow<'static, str>>,
    default_message: impl Into<Cow<'static, str>>,
    context: &str,
) -> Error {
    let error_key = error_key.into();
    let default_message = default_message.into();
    if let Some(bonds) = bonds {
        emit_log(
            bonds,
            Level::Error,
            context,
            [("errorKey", Value::String(error_key.to_string()))],
        );
    }
    Error::new(
        StatusCode::INTERNAL_SERVER_ERROR,
        error_key,
        default_message,
    )
    .localized(bonds)
}

fn emit_log<const N: usize>(
    bonds: &Registry,
    level: Level,
    message: &str,
    pairs: [(&str, Value); N],
) {
    let Some(logger) = bonds.get(crate::logger::LOGGER) else {
        return;
    };
    let mut fields = Map::new();
    for (key, value) in pairs {
        fields.insert(key.to_owned(), value);
    }
    logger.emit(Entry {
        level,
        message,
        fields: &fields,
    });
}

/// Extract a trimmed non-empty query string parameter.
pub fn query_string(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|text| !text.is_empty())
}

/// Parse a leading base-10 integer like JavaScript's `parseInt(str, 10)`.
fn parse_leading_int(raw: &str) -> Option<i64> {
    let trimmed = raw.trim_start();
    if trimmed.is_empty() {
        return None;
    }
    let (negative, rest) = if let Some(rest) = trimmed.strip_prefix('-') {
        (true, rest)
    } else if let Some(rest) = trimmed.strip_prefix('+') {
        (false, rest)
    } else {
        (false, trimmed)
    };
    let digits_len = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits_len == 0 {
        return None;
    }
    let magnitude = rest[..digits_len].parse::<i64>().ok()?;
    Some(if negative {
        magnitude.saturating_neg()
    } else {
        magnitude
    })
}

/// Parse and clamp a `limit` query parameter to `1..=max`, returning `None` when absent or NaN.
pub fn query_limit(value: Option<&str>, max: u32) -> Option<u32> {
    let parsed = parse_leading_int(value?)?;
    let upper = i64::from(max.max(1));
    Some(parsed.clamp(1, upper) as u32)
}

/// Parse and clamp an `offset` query parameter to `>= 0`, returning `None` when absent or NaN.
pub fn query_offset(value: Option<&str>) -> Option<u32> {
    let parsed = parse_leading_int(value?)?;
    Some(parsed.clamp(0, i64::from(u32::MAX)) as u32)
}

/// Validate a non-empty route `:id` parameter (accepts any non-empty string, not only UUIDs).
pub fn validate_id_param(value: &str) -> Result<&str, ValidationIssue> {
    if value.trim().is_empty() {
        return Err(ValidationIssue {
            path: "id".to_owned(),
            message: "String must contain at least 1 character(s)".to_owned(),
        });
    }
    Ok(value)
}
