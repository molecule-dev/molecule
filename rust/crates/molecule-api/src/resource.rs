//! HTTP conventions shared by Molecule resources.

mod crud;
mod helpers;
mod request;

pub use crate::rate_limit::Throttle;
pub use crud::{
    BaseProps, Query, QueryCursor, QueryOrderBy, Resource, ResourceBody, ResourceResponse,
    ValidationIssue, create, create_request_handler, del, parse_query, query, read, update,
};
pub use helpers::{
    DEFAULT_MAX_LIST_LIMIT, ErrorFallback, TaggedError, TaggedErrorInfo, query_limit, query_offset,
    query_string, respond_error, send_server_error, validate_id_param,
};
pub use request::{HandlerFuture, RequestMapping, WireMapping, adapt_handler};

use std::borrow::Cow;
use std::sync::Arc;

use async_trait::async_trait;
use axum::Json;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

use crate::bond::{Category, Registry};
use crate::data_store::DataStore;
use crate::database::DatabaseError;
use crate::i18n::{TranslateOptions, translate};

/// Shared named authorizers for polymorphic resource attachments.
pub const PARENT_ACCESS: Category<dyn ParentPolicy> = Category::new("resource/access-policies");

/// Operation a viewer wants to perform on an attachment.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParentAction {
    Read,
    Create,
    Moderate,
}

/// Policy input referencing one canonical parent and its current viewer.
#[derive(Clone, Copy)]
pub struct ParentContext<'a> {
    pub resource_type: &'a str,
    pub resource_id: &'a str,
    pub viewer: Option<Uuid>,
    pub action: ParentAction,
}

/// Decide parent access using the same store or transaction as the caller.
#[async_trait]
pub trait ParentPolicy: Send + Sync {
    async fn allows(
        &self,
        parent: ParentContext<'_>,
        store: &DataStore<'_>,
    ) -> Result<bool, DatabaseError>;
}

/// A point-in-time selection of an access policy for a particular resource type.
pub enum ParentAccess {
    /// No policy has been configured for the application.
    Public,
    /// Policies exist but none permits application access for this resource type.
    Denied,
    /// The named resource policy, or the application's wildcard policy.
    Policy(Arc<dyn ParentPolicy>),
}

impl ParentAccess {
    /// Choose the named policy before the `*` fallback. Once policies exist, unmatched types are denied.
    pub fn resolve(registry: &Registry, resource_type: &str) -> Self {
        let policies = registry.named(PARENT_ACCESS);
        if policies.is_empty() {
            return Self::Public;
        }
        policies
            .get(resource_type)
            .or_else(|| policies.get("*"))
            .map_or(Self::Denied, |policy| Self::Policy(policy.clone()))
    }

    /// Evaluate this selection for the supplied resource and viewer.
    pub async fn allows(
        &self,
        parent: ParentContext<'_>,
        store: &DataStore<'_>,
    ) -> Result<bool, DatabaseError> {
        match self {
            Self::Public => Ok(true),
            Self::Denied => Ok(false),
            Self::Policy(policy) => policy.allows(parent, store).await,
        }
    }
}

/// A resource failure with a public message and portable translation key.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Error {
    #[serde(skip)]
    status: StatusCode,
    error_key: Cow<'static, str>,
    error: Cow<'static, str>,
}

impl Error {
    /// Create an error using only data safe for the API caller.
    pub fn new(
        status: StatusCode,
        key: impl Into<Cow<'static, str>>,
        message: impl Into<Cow<'static, str>>,
    ) -> Self {
        Self {
            status,
            error_key: key.into(),
            error: message.into(),
        }
    }

    pub fn status(&self) -> StatusCode {
        self.status
    }

    pub fn error_key(&self) -> &str {
        &self.error_key
    }

    pub fn message(&self) -> &str {
        &self.error
    }

    /// The common unauthorized resource response.
    pub fn unauthorized() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "resource.error.unauthorized",
            "Unauthorized.",
        )
    }

    /// The common forbidden resource response.
    pub fn forbidden() -> Self {
        Self::new(
            StatusCode::FORBIDDEN,
            "resource.error.forbidden",
            "Forbidden.",
        )
    }

    /// Forbidden response with a resource-specific translation key.
    pub fn forbidden_with(
        key: impl Into<Cow<'static, str>>,
        message: impl Into<Cow<'static, str>>,
    ) -> Self {
        Self::new(StatusCode::FORBIDDEN, key, message)
    }

    /// Present the same response for a missing resource or denied access.
    pub fn not_found() -> Self {
        Self::new(
            StatusCode::NOT_FOUND,
            "resource.error.notFound",
            "Not found.",
        )
    }

    /// Not-found response with a resource-specific translation key.
    pub fn not_found_with(
        key: impl Into<Cow<'static, str>>,
        message: impl Into<Cow<'static, str>>,
    ) -> Self {
        Self::new(StatusCode::NOT_FOUND, key, message)
    }

    /// Format structured validation issues as `"path: message, ..."` with HTTP 400.
    pub fn validation(key: impl Into<Cow<'static, str>>, issues: &[ValidationIssue]) -> Self {
        let message = if issues.is_empty() {
            "Validation failed.".to_owned()
        } else {
            issues
                .iter()
                .map(|issue| {
                    if issue.path.is_empty() {
                        issue.message.clone()
                    } else {
                        format!("{}: {}", issue.path, issue.message)
                    }
                })
                .collect::<Vec<_>>()
                .join(", ")
        };
        Self::new(StatusCode::BAD_REQUEST, key, message)
    }

    /// A redacted server failure for a resource operation.
    pub fn failed(key: &'static str, message: &'static str) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, key, message)
    }

    /// Localize a public error while preserving its status and error key.
    pub fn localized(mut self, bonds: Option<&Registry>) -> Self {
        if let Some(bonds) = bonds {
            self.error = Cow::Owned(translate(
                bonds,
                &self.error_key,
                None,
                TranslateOptions {
                    default_value: Some(&self.error),
                    ..TranslateOptions::default()
                },
            ));
        }
        self
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.status, Json(self)).into_response()
    }
}

/// Common portable handler failures. Infrastructure error details stay on the server.
#[derive(Clone, Copy, Debug)]
pub enum PortableError {
    Unauthorized { trailing_period: bool },
    Internal,
}

#[derive(Clone)]
pub(crate) struct UnexpectedHandlerFailure;

impl IntoResponse for PortableError {
    fn into_response(self) -> Response {
        match self {
            Self::Unauthorized { trailing_period } => (
                StatusCode::UNAUTHORIZED,
                [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                if trailing_period {
                    "Unauthorized."
                } else {
                    "Unauthorized"
                },
            )
                .into_response(),
            Self::Internal => {
                let mut response = (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
                    Json(json!({"error":"Internal Server Error"})),
                )
                    .into_response();
                response.extensions_mut().insert(UnexpectedHandlerFailure);
                response
            }
        }
    }
}
