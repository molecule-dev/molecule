//! Verification sessions and authenticated identity webhooks.

use std::{collections::BTreeMap, error::Error, fmt};

use async_trait::async_trait;
use http::HeaderMap;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Map, Value};

use crate::{bond::Category, http::HttpError, secrets::SecretValue};

pub const KYC: Category<dyn KycProvider> = Category::new("kyc");

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VerificationType {
    Document,
    IdNumber,
    Address,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    #[default]
    Pending,
    RequiresInput,
    Processing,
    Verified,
    Canceled,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSession {
    pub user_id: String,
    #[serde(rename = "type")]
    pub kind: VerificationType,
    pub return_url: Option<String>,
    #[serde(default)]
    pub metadata: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub session_id: String,
    /// The hosted URL grants access to the session. Serialize it only to its creator.
    #[serde(serialize_with = "serialize_url")]
    pub url: Option<SecretValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
}

fn serialize_url<S: Serializer>(value: &Option<SecretValue>, out: S) -> Result<S::Ok, S::Error> {
    value.as_ref().map(SecretValue::expose).serialize(out)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatus {
    pub session_id: String,
    pub status: Status,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<VerificationType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_reason: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub enum EventKind {
    #[serde(rename = "verification.verified")]
    Verified,
    #[serde(rename = "verification.requires_input")]
    RequiresInput,
    #[serde(rename = "verification.canceled")]
    Canceled,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    #[serde(rename = "type")]
    pub kind: EventKind,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_type: Option<VerificationType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<Map<String, Value>>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum KycError {
    MissingCredential(&'static str),
    InvalidSignature,
    ExpiredSignature,
    InvalidEvent,
    UnsupportedEvent,
    Transport(HttpError),
}

impl From<HttpError> for KycError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

impl fmt::Display for KycError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingCredential(name) => {
                write!(out, "Required identity setting '{name}' is missing.")
            }
            Self::InvalidSignature => out.write_str("Invalid verification webhook signature."),
            Self::ExpiredSignature => out.write_str("Verification webhook signature has expired."),
            Self::InvalidEvent => out.write_str("Invalid verification webhook payload."),
            Self::UnsupportedEvent => out.write_str("Unsupported verification webhook event."),
            Self::Transport(error) => error.fmt(out),
        }
    }
}

impl Error for KycError {}

#[async_trait]
pub trait KycProvider: Send + Sync {
    async fn create_session(&self, options: &CreateSession) -> Result<Session, KycError>;
    async fn get_status(&self, id: &str) -> Result<SessionStatus, KycError>;
    async fn cancel_session(&self, id: &str) -> Result<SessionStatus, KycError>;
    fn process_webhook(&self, headers: &HeaderMap, payload: &[u8]) -> Result<Event, KycError>;
}
