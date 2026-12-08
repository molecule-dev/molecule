//! Provider-neutral inbound email with signed receipt and optional threaded replies.

use std::{collections::BTreeMap, fmt, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{
    bond::{Category, MissingBond, Registry},
    email::EmailError,
};

pub const EMAILS_INBOUND: Category<dyn InboundEmailProvider> = Category::new("emails-inbound");

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub name: String,
    pub content_type: String,
    pub content_base64: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_id: Option<String>,
}

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum Header {
    Single(String),
    Multiple(Vec<String>),
}

impl Header {
    pub fn first(&self) -> Option<&str> {
        match self {
            Self::Single(value) => Some(value),
            Self::Multiple(values) => values.first().map(String::as_str),
        }
    }
}

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundEmail {
    pub id: String,
    pub from: String,
    pub to: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cc: Option<Vec<String>>,
    pub subject: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html_body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<Attachment>>,
    pub headers: BTreeMap<String, Header>,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub received_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_reply_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub references: Option<Vec<String>>,
}

impl fmt::Debug for InboundEmail {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.debug_struct("InboundEmail")
            .field("recipient_count", &self.to.len())
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    pub subject: Option<String>,
    pub text_body: Option<String>,
    pub html_body: Option<String>,
    pub attachments: Option<Vec<Attachment>>,
    pub from: Option<String>,
    pub headers: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct ReplyResult {
    pub id: String,
}

pub enum Payload<'a> {
    Raw(&'a [u8]),
    Fields(&'a Map<String, Value>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InboundError {
    NotConfigured,
    InvalidPayload,
    TooLarge,
    InvalidSignature,
    UnsupportedReply,
    InvalidReply,
    Delivery(EmailError),
    UpstreamUnavailable,
    UpstreamStatus {
        status: u16,
        retry_after_seconds: Option<u64>,
    },
}

impl InboundError {
    pub fn code(self) -> &'static str {
        match self {
            Self::NotConfigured => "config.notConfigured",
            Self::InvalidPayload => "emailsInbound.error.invalidPayload",
            Self::TooLarge => "emailsInbound.error.tooLarge",
            Self::InvalidSignature => "emailsInbound.error.invalidSignature",
            Self::UnsupportedReply => "emailsInbound.error.unsupportedReply",
            Self::InvalidReply => "emailsInbound.error.invalidReply",
            Self::Delivery(_) => "emailsInbound.error.replyDelivery",
            Self::UpstreamUnavailable | Self::UpstreamStatus { .. } => {
                "emailsInbound.error.upstreamUnavailable"
            }
        }
    }
}

impl fmt::Display for InboundError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(self.code())
    }
}

impl std::error::Error for InboundError {}

pub type Result<T> = std::result::Result<T, InboundError>;

#[async_trait]
pub trait InboundEmailProvider: Send + Sync {
    async fn parse_webhook(&self, headers: &HeaderMap, body: Payload<'_>) -> Result<InboundEmail>;
    async fn verify_signature(&self, headers: &HeaderMap, body: &[u8]) -> Result<bool>;

    async fn receive(&self, headers: &HeaderMap, body: &[u8]) -> Result<InboundEmail> {
        if !self.verify_signature(headers, body).await? {
            return Err(InboundError::InvalidSignature);
        }
        self.parse_webhook(headers, Payload::Raw(body)).await
    }

    fn supports_reply(&self) -> bool {
        false
    }

    async fn reply_to(&self, _email: &InboundEmail, _reply: Reply) -> Result<ReplyResult> {
        Err(InboundError::UnsupportedReply)
    }
}

pub fn provider(
    bonds: &Registry,
) -> std::result::Result<Arc<dyn InboundEmailProvider>, MissingBond> {
    bonds.require(EMAILS_INBOUND)
}
