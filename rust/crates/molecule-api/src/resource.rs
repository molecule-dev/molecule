//! HTTP error responses shared by Molecule resources.

use std::borrow::Cow;

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Serialize;

/// A resource failure with a public message and portable translation key.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Error {
    #[serde(skip)]
    status: StatusCode,
    error_key: &'static str,
    error: Cow<'static, str>,
}

impl Error {
    /// Create an error using only data safe for the API caller.
    pub fn new(
        status: StatusCode,
        key: &'static str,
        message: impl Into<Cow<'static, str>>,
    ) -> Self {
        Self {
            status,
            error_key: key,
            error: message.into(),
        }
    }

    /// The common unauthorized resource response.
    pub fn unauthorized() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "resource.error.unauthorized",
            "Unauthorized.",
        )
    }

    /// A redacted server failure for a resource operation.
    pub fn failed(key: &'static str, message: &'static str) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, key, message)
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.status, Json(self)).into_response()
    }
}
