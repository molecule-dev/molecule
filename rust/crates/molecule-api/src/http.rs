//! Portable outbound HTTP requests and bounded responses.

mod application;
pub mod body_encoding;

pub use application::{
    ApplicationClient, CredentialsMode, RedirectMode, RequestBody, RequestError, RequestOptions,
    ResponseStatusText, ResponseType, request_url, response_json, response_status_text,
    response_text,
};

use std::fmt;
use std::time::Duration;

use async_trait::async_trait;
use http::{Request, Response};

use crate::bond::Category;

/// The application HTTP client.
pub const HTTP: Category<dyn HttpClient> = Category::new("http");

/// Errors describe the operation without printing URLs, headers, or payloads.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HttpError {
    InvalidConfiguration,
    InvalidRequest,
    Unavailable,
    TimedOut,
    Rejected(u16),
    InvalidResponse,
}

impl HttpError {
    /// Return whether this error represents a request timeout.
    pub const fn is_timeout(self) -> bool {
        matches!(self, Self::TimedOut)
    }

    /// Return whether this error represents an explicit cancellation.
    pub const fn is_cancelled(self) -> bool {
        false
    }
}

impl fmt::Display for HttpError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidConfiguration => formatter.write_str("invalid HTTP client configuration"),
            Self::InvalidRequest => formatter.write_str("invalid HTTP request"),
            Self::Unavailable => formatter.write_str("HTTP endpoint unavailable"),
            Self::TimedOut => formatter.write_str("HTTP request timed out"),
            Self::Rejected(status) => {
                write!(formatter, "HTTP endpoint rejected the request ({status})")
            }
            Self::InvalidResponse => formatter.write_str("invalid HTTP response"),
        }
    }
}

impl std::error::Error for HttpError {}

/// Outbound service failure with an optional public translation key.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ServiceError {
    pub kind: HttpError,
    pub error_key: Option<String>,
    pub retry_after_seconds: Option<u64>,
}

impl ServiceError {
    pub fn refused(status: u16, key: Option<&str>) -> Self {
        Self {
            kind: HttpError::Rejected(status),
            error_key: key.map(str::to_owned),
            retry_after_seconds: None,
        }
    }
}

impl From<HttpError> for ServiceError {
    fn from(kind: HttpError) -> Self {
        Self {
            kind,
            error_key: None,
            retry_after_seconds: None,
        }
    }
}

impl fmt::Display for ServiceError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.kind.fmt(out)
    }
}

impl std::error::Error for ServiceError {}

/// A client that sends an HTTP request with an optional per-request deadline.
#[async_trait]
pub trait HttpClient: Send + Sync {
    async fn request(
        &self,
        request: Request<Vec<u8>>,
        timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>, HttpError>;

    /// Return a bounded response at any status when the transport exposes it.
    async fn request_with_status(
        &self,
        request: Request<Vec<u8>>,
        timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>, HttpError> {
        self.request(request, timeout).await
    }
}
