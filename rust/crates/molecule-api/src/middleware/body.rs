//! Bounded JSON extraction with access to the unchanged wire bytes.

use axum::Json;
use axum::body::{Bytes, to_bytes};
use axum::extract::{FromRequest, Request};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::json;

/// Maximum size of a JSON request body, matching the TypeScript default.
pub const MAX_JSON_BYTES: usize = 2 * 1024 * 1024;

/// A deserialized JSON body and the exact bytes used to deserialize it.
pub struct JsonBody<T> {
    pub raw: Bytes,
    pub value: T,
}

/// Reasons a typed request body could not reach its handler.
#[derive(Debug)]
pub enum BodyRejection {
    UnsupportedMediaType,
    TooLarge,
    BadRequest,
    InvalidField { field: String, code: &'static str },
}

#[derive(Serialize)]
struct ValidationIssue {
    field: String,
    code: &'static str,
    message: &'static str,
}

impl IntoResponse for BodyRejection {
    fn into_response(self) -> Response {
        let (status, body) = match self {
            Self::TooLarge => (
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({
                    "error": "The request is too large.", "errorKey": "middleware.error.payloadTooLarge"
                }),
            ),
            Self::UnsupportedMediaType => (
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                json!({
                    "error": "Unsupported media type.", "errorKey": "middleware.error.unsupportedMediaType"
                }),
            ),
            Self::BadRequest => (
                StatusCode::BAD_REQUEST,
                json!({
                    "error": "Bad request.", "errorKey": "middleware.error.badRequest"
                }),
            ),
            Self::InvalidField { field, code } => (
                StatusCode::BAD_REQUEST,
                json!({
                    "error": "Validation failed",
                    "errors": [ValidationIssue { field, code, message: "Invalid request field" }]
                }),
            ),
        };
        (status, Json(body)).into_response()
    }
}

impl<S, T> FromRequest<S> for JsonBody<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = BodyRejection;

    async fn from_request(request: Request, _state: &S) -> Result<Self, Self::Rejection> {
        let is_json = request
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .is_some_and(|media_type| media_type.trim().eq_ignore_ascii_case("application/json"));
        if !is_json {
            return Err(BodyRejection::UnsupportedMediaType);
        }
        let raw = to_bytes(request.into_body(), MAX_JSON_BYTES)
            .await
            .map_err(|error| {
                if std::error::Error::source(&error)
                    .is_some_and(|source| source.is::<http_body_util::LengthLimitError>())
                {
                    BodyRejection::TooLarge
                } else {
                    BodyRejection::BadRequest
                }
            })?;
        let mut deserializer = serde_json::Deserializer::from_slice(&raw);
        let value = serde_path_to_error::deserialize(&mut deserializer).map_err(|error| {
            if error.inner().classify() == serde_json::error::Category::Data {
                BodyRejection::InvalidField {
                    field: error
                        .path()
                        .iter()
                        .map(ToString::to_string)
                        .collect::<Vec<_>>()
                        .join("."),
                    code: "invalid_type",
                }
            } else {
                BodyRejection::BadRequest
            }
        })?;
        deserializer.end().map_err(|_| BodyRejection::BadRequest)?;
        Ok(Self { raw, value })
    }
}
