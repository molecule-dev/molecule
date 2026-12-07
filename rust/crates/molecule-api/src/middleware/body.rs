//! Bounded JSON and form extraction with access to the unchanged wire bytes.

use axum::Json;
use axum::body::{Bytes, to_bytes};
use axum::extract::{FromRequest, Request};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

/// Maximum size of a JSON request body, matching the TypeScript default.
pub const MAX_JSON_BYTES: usize = 2 * 1024 * 1024;
const MAX_FORM_FIELDS: usize = 100;
const MAX_FORM_FIELD_BYTES: usize = 1024 * 1024;
const MAX_FORM_WIRE_BYTES: usize = 3 * MAX_JSON_BYTES + 2 * MAX_FORM_FIELDS;

/// A deserialized JSON body and the exact bytes used to deserialize it.
pub struct JsonBody<T> {
    pub raw: Bytes,
    pub value: T,
}

/// A typed URL-encoded body. Each field uses JSON notation where applicable.
pub struct FormBody<T> {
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
        let raw = request_body(request, "application/json", MAX_JSON_BYTES).await?;
        let mut deserializer = serde_json::Deserializer::from_slice(&raw);
        let value = serde_path_to_error::deserialize(&mut deserializer).map_err(invalid_json)?;
        deserializer.end().map_err(|_| BodyRejection::BadRequest)?;
        Ok(Self { raw, value })
    }
}

impl<S, T> FromRequest<S> for FormBody<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = BodyRejection;

    async fn from_request(request: Request, _state: &S) -> Result<Self, Self::Rejection> {
        let raw = request_body(
            request,
            "application/x-www-form-urlencoded",
            MAX_FORM_WIRE_BYTES,
        )
        .await?;
        for (index, _) in raw.iter().enumerate().filter(|(_, byte)| **byte == b'%') {
            if !raw
                .get(index + 1..index + 3)
                .is_some_and(|escape| escape.iter().all(u8::is_ascii_hexdigit))
            {
                return Err(BodyRejection::BadRequest);
            }
        }
        let mut fields = Map::new();
        let mut total = 0;
        for (count, (name, value)) in url::form_urlencoded::parse(&raw).enumerate() {
            total += name.len() + value.len();
            if count >= MAX_FORM_FIELDS
                || value.len() > MAX_FORM_FIELD_BYTES
                || total > MAX_JSON_BYTES
            {
                return Err(BodyRejection::TooLarge);
            }
            let value =
                serde_json::from_str(&value).unwrap_or_else(|_| Value::String(value.into_owned()));
            fields.insert(name.into_owned(), value);
        }
        let value =
            serde_path_to_error::deserialize(Value::Object(fields)).map_err(invalid_json)?;
        Ok(Self { raw, value })
    }
}

fn matches_content_type(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|content_type| content_type.split(';').next())
        .is_some_and(|media_type| media_type.trim().eq_ignore_ascii_case(expected))
}

async fn request_body(
    request: Request,
    content_type: &str,
    limit: usize,
) -> Result<Bytes, BodyRejection> {
    if !matches_content_type(request.headers(), content_type) {
        return Err(BodyRejection::UnsupportedMediaType);
    }
    to_bytes(request.into_body(), limit).await.map_err(|error| {
        if std::error::Error::source(&error)
            .is_some_and(|source| source.is::<http_body_util::LengthLimitError>())
        {
            BodyRejection::TooLarge
        } else {
            BodyRejection::BadRequest
        }
    })
}

fn invalid_json(error: serde_path_to_error::Error<serde_json::Error>) -> BodyRejection {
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
}
