//! Resend wire types and bounded direct API transport.

use std::fmt;

use http::Method;
use molecule_api::{
    analytics::{BondFailure, BondFailures},
    http::HttpError,
    secrets::ConfigNotConfigured,
};
use molecule_api_http::{body, send};
use serde::Serialize;
use serde_json::Value;

use super::{BOND, Resend};

/// One inline, base64-encoded attachment as accepted by Resend.
#[derive(Serialize)]
pub struct ResendAttachment {
    pub content: String,
    pub filename: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_id: Option<String>,
}

/// Fields sent to Resend's `POST /emails` endpoint.
#[derive(Serialize)]
pub struct ResendRequest {
    pub from: String,
    pub to: Vec<String>,
    pub subject: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub cc: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub bcc: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<ResendAttachment>,
}

/// Delivery status and optional Resend-generated message identifier.
pub struct ResendResponse {
    pub status: u16,
    pub id: Option<String>,
}

/// Untrusted provider rejection details. Read fields explicitly when needed.
pub struct ResendErrorBody {
    pub status_code: Option<u16>,
    pub message: Option<String>,
    pub name: Option<String>,
}

/// Non-success response from Resend. Debug and display omit vendor-supplied text.
pub struct ResendApiError {
    pub status: u16,
    pub body: Option<ResendErrorBody>,
}

impl ResendApiError {
    pub fn code(&self) -> Option<&str> {
        self.body.as_ref()?.name.as_deref()
    }
}

impl fmt::Debug for ResendApiError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output
            .debug_struct("ResendApiError")
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

impl fmt::Display for ResendApiError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(output, "Resend API error {}", self.status)
    }
}

impl std::error::Error for ResendApiError {}

#[derive(Debug)]
pub enum ResendError {
    ConfigNotConfigured(ConfigNotConfigured),
    InvalidRequest,
    Transport(HttpError),
    Api(ResendApiError),
}

impl fmt::Display for ResendError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ConfigNotConfigured(error) => error.fmt(output),
            Self::InvalidRequest => {
                output.write_str("Email addresses and subjects must fit on one line")
            }
            Self::Transport(error) => error.fmt(output),
            Self::Api(error) => error.fmt(output),
        }
    }
}

impl std::error::Error for ResendError {}

pub(super) fn track_send_failure(failures: &BondFailures) {
    failures.track(BondFailure {
        bond: BOND,
        operation: "send",
        error_name: "ResendError",
        message: None,
        detail: None,
    });
}

impl Resend {
    /// Send the native request and return its HTTP status and optional Resend ID.
    pub async fn send(&self, request: &ResendRequest) -> Result<ResendResponse, ResendError> {
        self.send_request(request).await.inspect_err(|error| {
            if let Some(failures) = &self.failures {
                match error {
                    ResendError::Api(error) => {
                        failures.track_http(BOND, "send", "ResendHttp", error.status)
                    }
                    _ => track_send_failure(failures),
                }
            }
        })
    }

    async fn send_request(&self, request: &ResendRequest) -> Result<ResendResponse, ResendError> {
        if [&request.from, &request.subject]
            .into_iter()
            .chain(&request.to)
            .chain(&request.cc)
            .chain(&request.bcc)
            .chain(&request.reply_to)
            .any(|value| value.contains(['\r', '\n']))
        {
            return Err(ResendError::InvalidRequest);
        }
        let outgoing = self
            .client
            .request(Method::POST, &["emails"])
            .map_err(ResendError::Transport)?;
        let response = send(outgoing.json(request))
            .await
            .map_err(ResendError::Transport)?;
        let status = response.status();
        let bytes = body(response).await.map_err(ResendError::Transport)?;
        let data = serde_json::from_slice::<Value>(&bytes).ok();
        let data = data.as_ref().and_then(Value::as_object);
        if !status.is_success() {
            let body = data.map(|data| ResendErrorBody {
                status_code: data
                    .get("statusCode")
                    .and_then(Value::as_u64)
                    .and_then(|code| u16::try_from(code).ok()),
                message: data
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                name: data.get("name").and_then(Value::as_str).map(str::to_owned),
            });
            return Err(ResendError::Api(ResendApiError {
                status: status.as_u16(),
                body,
            }));
        }
        Ok(ResendResponse {
            status: status.as_u16(),
            id: data
                .and_then(|data| data.get("id"))
                .and_then(Value::as_str)
                .map(str::to_owned),
        })
    }
}
