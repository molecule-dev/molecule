//! Structured request logging after successful completion of the response body.

use std::collections::BTreeSet;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use http::{Extensions, Method, StatusCode};
use serde_json::{Map, Value};

use crate::logger::{Entry, Level, Log};

use super::response_completion::observe;

/// Structured request and response metadata available at completion.
pub struct RequestLogContext<'a> {
    pub method: &'a Method,
    pub path: &'a str,
    pub status: StatusCode,
    pub duration: Duration,
    pub request_extensions: &'a Extensions,
    pub response_extensions: &'a Extensions,
}

pub type ResolveFields = dyn Fn(RequestLogContext<'_>) -> Option<Map<String, Value>> + Send + Sync;

/// Settings for request logging. Incoming headers, query strings and request bodies are omitted.
pub struct RequestLogging {
    pub log: Arc<Log>,
    pub exclude_paths: BTreeSet<String>,
    pub base_fields: Map<String, Value>,
    pub resolve_fields: Option<Arc<ResolveFields>>,
}

impl RequestLogging {
    /// Use the request logging defaults, including exact exclusion of `/health`.
    pub fn new(log: Arc<Log>) -> Self {
        Self {
            log,
            exclude_paths: BTreeSet::from(["/health".to_owned()]),
            base_fields: Map::new(),
            resolve_fields: None,
        }
    }
}

/// Axum middleware that emits a single record for a completed response.
pub async fn log_request(
    State(settings): State<Arc<RequestLogging>>,
    request: Request,
    next: Next,
) -> Response {
    if settings.exclude_paths.contains(request.uri().path()) {
        return next.run(request).await;
    }
    observe(
        request,
        next,
        settings.resolve_fields.is_some(),
        move |record, extensions| {
            let level = if record.status.is_server_error() {
                Level::Error
            } else if record.status.is_client_error() {
                Level::Warn
            } else {
                Level::Info
            };
            let mut fields = record.fields();
            fields.insert("event".into(), "http.request".into());
            fields.extend(settings.base_fields.clone());
            if let Some((resolve, extensions)) = settings.resolve_fields.as_ref().zip(extensions) {
                let context = RequestLogContext {
                    method: &record.method,
                    path: record.path(),
                    status: record.status,
                    duration: record.duration(),
                    request_extensions: &extensions.request,
                    response_extensions: &extensions.response,
                };
                if let Ok(Some(resolved)) = catch_unwind(AssertUnwindSafe(|| resolve(context))) {
                    fields.extend(resolved);
                }
            }
            settings.log.emit(Entry {
                level,
                message: "http.request",
                fields: &fields,
            });
        },
    )
    .await
}
