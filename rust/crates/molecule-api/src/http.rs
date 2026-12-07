//! Portable outbound HTTP requests and bounded responses.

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

/// A client that sends an HTTP request with an optional per-request deadline.
#[async_trait]
pub trait HttpClient: Send + Sync {
    async fn request(
        &self,
        request: Request<Vec<u8>>,
        timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>, HttpError>;
}
