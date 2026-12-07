//! Structured request logging after successful completion of the response body.

use std::collections::BTreeSet;
use std::sync::Arc;

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use serde_json::{Map, Value};

use crate::logger::{Entry, Level, Log};

use super::response_completion::observe;

/// Settings for request logging. Incoming headers, query strings and request bodies are omitted.
pub struct RequestLogging {
    pub log: Arc<Log>,
    pub exclude_paths: BTreeSet<String>,
    pub base_fields: Map<String, Value>,
}

impl RequestLogging {
    /// Use the request logging defaults, including exact exclusion of `/health`.
    pub fn new(log: Arc<Log>) -> Self {
        Self {
            log,
            exclude_paths: BTreeSet::from(["/health".to_owned()]),
            base_fields: Map::new(),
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
    observe(request, next, move |record| {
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
        settings.log.emit(Entry {
            level,
            message: "http.request",
            fields: &fields,
        });
    })
    .await
}
