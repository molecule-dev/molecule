//! Shared Axum handler, ownership-guard, schema-param, and auth-analytics middleware helpers
//! matching `@molecule/api-bonds-default-express`.

use std::{collections::BTreeMap, sync::Arc};

use axum::{
    extract::{Request, State},
    http::StatusCode,
    middleware::Next,
    response::Response,
};
use molecule_api::{
    analytics::{ANALYTICS, Event, Properties},
    bond::Registry,
    data_store::{DataStore, Identifier},
    database::{Cell, Database, DatabaseError, Parameter, Row},
    logger::{Entry, Level, Log},
};
use molecule_api_auth::{Auth, ResourceUser};

use crate::billing::{json_error, json_response, json_str, translate_default};

/// Result of an ownership check: either the owned row or `NotFound` (HTTP 404 — never 403 so row
/// existence is not leaked to non-owners).
#[derive(Clone, Debug, PartialEq)]
pub enum AuthzResult<T> {
    Allowed(T),
    NotFound,
}

impl<T> AuthzResult<T> {
    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Allowed(_))
    }

    pub fn status_if_denied(&self) -> Option<StatusCode> {
        matches!(self, Self::NotFound).then_some(StatusCode::NOT_FOUND)
    }

    pub fn into_row(self) -> Option<T> {
        match self {
            Self::Allowed(row) => Some(row),
            Self::NotFound => None,
        }
    }
}

/// Look up a row by `id` and verify the caller owns it via `owner_id`. Returns `AuthzResult::NotFound`
/// both when missing and when owned by another user (no IDOR existence leak).
pub async fn require_ownership(
    database: Arc<dyn Database>,
    table: &str,
    id: Parameter<'_>,
    user_id: &str,
) -> Result<AuthzResult<Row>, DatabaseError> {
    require_column_ownership(database, table, id, "owner_id", user_id).await
}

/// Variant of [`require_ownership`] for tables scoped by `user_id` instead of `owner_id`.
pub async fn require_user_ownership(
    database: Arc<dyn Database>,
    table: &str,
    id: Parameter<'_>,
    user_id: &str,
) -> Result<AuthzResult<Row>, DatabaseError> {
    require_column_ownership(database, table, id, "user_id", user_id).await
}

async fn require_column_ownership(
    database: Arc<dyn Database>,
    table: &str,
    id: Parameter<'_>,
    owner_column: &str,
    user_id: &str,
) -> Result<AuthzResult<Row>, DatabaseError> {
    let table = Identifier::new(table)?;
    let store = DataStore::new(database);
    let Some(row) = store.find_by_id(&table, id).await? else {
        return Ok(AuthzResult::NotFound);
    };
    let matches_owner = match row.get(owner_column) {
        Some(Cell::Text(owner)) => owner == user_id,
        Some(Cell::Integer(owner)) => owner.to_string() == user_id,
        _ => false,
    };
    if !matches_owner {
        return Ok(AuthzResult::NotFound);
    }
    Ok(AuthzResult::Allowed(row))
}

/// Standard 401 Unauthorized response matching `@molecule/api-bonds-default-express`.
pub fn unauthorized_response(bonds: &Registry) -> Response {
    json_error(
        StatusCode::UNAUTHORIZED,
        &translate_default(bonds, "auth.unauthorized", "Unauthorized"),
    )
}

/// Standard 400 validation error response (`{ "error": "Validation failed", "issues": <json> }`).
pub fn validation_error_response(bonds: &Registry, issues_json: &str) -> Response {
    let error = translate_default(bonds, "validation.failed", "Validation failed");
    let issues = if issues_json.trim().is_empty() {
        "[]"
    } else {
        issues_json.trim()
    };
    json_response(
        StatusCode::BAD_REQUEST,
        format!(r#"{{"error":{},"issues":{issues}}}"#, json_str(&error)),
    )
}

/// Standard 500 internal error response that logs the underlying cause through the bonded logger
/// before returning a generic localized error message.
pub fn internal_error_response(bonds: &Arc<Registry>, cause: Option<&str>) -> Response {
    let log_message = cause.unwrap_or("internalError() called without an underlying cause");
    Log::from_env(Arc::clone(bonds)).emit(Entry {
        level: Level::Error,
        message: log_message,
        fields: &Default::default(),
    });
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        &translate_default(bonds, "errors.internalServer", "Internal server error"),
    )
}

/// Axum middleware that verifies the session and inserts [`ResourceUser`], or returns 401.
pub async fn require_auth(
    State((auth, bonds)): State<(Auth, Arc<Registry>)>,
    mut request: Request,
    next: Next,
) -> Response {
    match auth
        .verify_session(request.headers(), request.method())
        .await
    {
        Ok(session) => {
            request
                .extensions_mut()
                .insert(ResourceUser(session.user_id));
            next.run(request).await
        }
        Err(_) => unauthorized_response(&bonds),
    }
}

/// Read the authenticated user ID placed on `request` by [`require_auth`] (`getUserId`).
pub fn get_user_id(request: &Request) -> Option<String> {
    request
        .extensions()
        .get::<ResourceUser>()
        .map(|user| user.0.to_string())
}

/// Like [`get_user_id`], but returns a standard 401 JSON error response when unauthenticated
/// (`requireUser`).
pub fn require_user(request: &Request, bonds: &Registry) -> Result<String, Response> {
    get_user_id(request).ok_or_else(|| unauthorized_response(bonds))
}

/// Read a route parameter by name (defaulting to `"id"`), returning `None` if missing or empty
/// (`getParamId`).
pub fn get_param_id<'a>(
    params: &'a BTreeMap<String, String>,
    name: Option<&str>,
) -> Option<&'a str> {
    let key = name.filter(|k| !k.is_empty()).unwrap_or("id");
    params
        .get(key)
        .map(String::as_str)
        .filter(|v| !v.is_empty())
}

/// Structured validation issue matching zod's `ValidationError` issue shape.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ValidationIssue {
    pub field: String,
    pub code: String,
    pub message: String,
}

/// Build a 400 validation error response directly from structured [`ValidationIssue`] entries.
pub fn validation_error_issues_response(bonds: &Registry, issues: &[ValidationIssue]) -> Response {
    let encoded: Vec<String> = issues
        .iter()
        .map(|issue| {
            format!(
                r#"{{"path":[{}],"code":{},"message":{}}}"#,
                json_str(&issue.field),
                json_str(&issue.code),
                json_str(&issue.message)
            )
        })
        .collect();
    validation_error_response(bonds, &format!("[{}]", encoded.join(",")))
}

/// Validate a non-empty route `:id` parameter (`idParamSchema`).
pub fn validate_id_param(value: &str) -> bool {
    !value.is_empty()
}

/// Validate a non-empty route `:id` parameter, returning structured issues on failure.
pub fn validate_id_param_checked(value: &str) -> Result<&str, Vec<ValidationIssue>> {
    if validate_id_param(value) {
        Ok(value)
    } else {
        Err(vec![ValidationIssue {
            field: "id".to_owned(),
            code: "too_small".to_owned(),
            message: "Too small: expected string to have >=1 characters".to_owned(),
        }])
    }
}

/// Validate a canonical UUID route `:id` parameter (`uuidParamSchema`).
pub fn validate_uuid_param(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &byte) in bytes.iter().enumerate() {
        let hyphen = matches!(idx, 8 | 13 | 18 | 23);
        if hyphen {
            if byte != b'-' {
                return false;
            }
        } else if !byte.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

/// Validate a canonical UUID route `:id` parameter, returning structured issues on failure.
pub fn validate_uuid_param_checked(value: &str) -> Result<&str, Vec<ValidationIssue>> {
    if validate_uuid_param(value) {
        Ok(value)
    } else {
        Err(vec![ValidationIssue {
            field: "id".to_owned(),
            code: "invalid_format".to_owned(),
            message: "Invalid UUID".to_owned(),
        }])
    }
}

/// State passed to [`track_auth_event`] middleware.
#[derive(Clone)]
pub struct AuthEventTracker {
    pub bonds: Arc<Registry>,
    pub event_name: &'static str,
}

/// Axum middleware that emits an analytics event + info log on 2xx/3xx auth responses and logs a
/// warning on 4xx auth failures, matching `@molecule/api-bonds-default-express`'s `trackAuthEvent`.
pub async fn track_auth_event(
    State(tracker): State<AuthEventTracker>,
    request: Request,
    next: Next,
) -> Response {
    let method = request.method().to_string();
    let user_id = request
        .extensions()
        .get::<ResourceUser>()
        .map(|user| user.0.to_string());
    let response = next.run(request).await;
    let status = response.status().as_u16();
    let user_label = user_id.as_deref().unwrap_or("-");
    if (200..400).contains(&status) {
        if let Some(analytics) = tracker.bonds.get(ANALYTICS) {
            let mut properties = Properties::new();
            properties.insert("method".to_owned(), method.clone().into());
            if let Some(id) = &user_id {
                properties.insert("userId".to_owned(), id.clone().into());
            }
            let _ = analytics
                .track(Event {
                    name: tracker.event_name.to_owned(),
                    properties: Some(properties),
                    user_id: user_id.clone(),
                    ..Event::default()
                })
                .await;
        }
        let message = format!(
            "[auth] {} method={method} userId={user_label} status={status}",
            tracker.event_name
        );
        Log::from_env(Arc::clone(&tracker.bonds)).emit(Entry {
            level: Level::Info,
            message: &message,
            fields: &Default::default(),
        });
    } else if (400..500).contains(&status) {
        let message = format!(
            "[auth] {} failed method={method} userId={user_label} status={status}",
            tracker.event_name
        );
        Log::from_env(Arc::clone(&tracker.bonds)).emit(Entry {
            level: Level::Warn,
            message: &message,
            fields: &Default::default(),
        });
    }
    response
}
