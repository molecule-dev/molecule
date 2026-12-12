//! Provider-neutral messaging with named bonds and checked inbound signatures.

mod client;

pub use client::{ChannelClient, MissingChannelProvider};

use std::fmt;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::bond::Category;

pub const CHANNEL: Category<dyn ChannelProvider> = Category::new("channel");

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub enum AttachmentSource {
    Url { url: String },
    Bytes { data: Vec<u8> },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", try_from = "AttachmentFields")]
pub struct Attachment {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub source: Option<AttachmentSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentFields {
    filename: Option<String>,
    content_type: Option<String>,
    url: Option<String>,
    data: Option<Vec<u8>>,
    caption: Option<String>,
}

impl TryFrom<AttachmentFields> for Attachment {
    type Error = &'static str;

    fn try_from(fields: AttachmentFields) -> Result<Self, Self::Error> {
        let source = match (fields.url, fields.data) {
            (Some(url), None) => Some(AttachmentSource::Url { url }),
            (None, Some(data)) => Some(AttachmentSource::Bytes { data }),
            (None, None) => None,
            (Some(_), Some(_)) => return Err("a channel attachment accepts either url or data"),
        };
        Ok(Self {
            filename: fields.filename,
            content_type: fields.content_type,
            source,
            caption: fields.caption,
        })
    }
}

#[derive(Deserialize, Serialize)]
pub struct Button {
    pub label: String,
    pub value: String,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Content {
    Text {
        text: String,
    },
    Rich {
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        buttons: Vec<Button>,
    },
    Media {
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
}

#[derive(Deserialize, Serialize)]
pub struct OutboundMessage {
    #[serde(flatten)]
    pub content: Content,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Attachment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
}

impl OutboundMessage {
    pub fn text(&self) -> Option<&str> {
        match &self.content {
            Content::Text { text } | Content::Rich { text, .. } => Some(text),
            Content::Media { text } => text.as_deref(),
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
    pub message_id: String,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub delivered_at: DateTime<Utc>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundMessage {
    pub from: String,
    pub channel: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Attachment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
    #[serde(rename = "thread_id", skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub received_at: DateTime<Utc>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Features {
    pub text: bool,
    pub buttons: bool,
    pub attachments: bool,
    pub threads: bool,
    pub signed_webhooks: bool,
}

/// A redacted messaging failure without provider response content or message text.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ChannelError {
    InvalidMessage,
    InvalidPayload,
    Unavailable,
    Unsupported,
}

impl fmt::Display for ChannelError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidMessage => "invalid channel message",
            Self::InvalidPayload => "invalid inbound message payload",
            Self::Unavailable => "channel provider unavailable",
            Self::Unsupported => "channel operation unsupported",
        })
    }
}

impl std::error::Error for ChannelError {}

#[async_trait]
pub trait ChannelProvider: Send + Sync {
    fn name(&self) -> &str;
    async fn send(
        &self,
        recipient: &str,
        message: &OutboundMessage,
    ) -> Result<SendResult, ChannelError>;
    fn features(&self) -> Features;

    fn verify_webhook_signature(&self, _headers: &HeaderMap, _body: &[u8]) -> bool {
        false
    }

    fn parse_inbound(&self, _payload: Value) -> Result<InboundMessage, ChannelError> {
        Err(ChannelError::Unsupported)
    }
}
