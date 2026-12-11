//! Provider-neutral inbound email with signed receipt and optional threaded replies.

mod client;

pub use client::{InboundEmailClient, InboundEmailClientError};

use std::{borrow::Cow, collections::BTreeMap, fmt, sync::Arc};

use async_trait::async_trait;
use base64::{
    Engine, alphabet,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use chrono::{DateTime, Utc};
use http::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{
    bond::{Category, MissingBond, Registry},
    email::{
        Address, Attachment as OutboundAttachment, Content, EMAILS, EmailError, Message, Recipients,
    },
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

/// Send an inbound reply using the configured outbound email transport.
pub async fn dispatch_bonded_reply(
    bonds: &Registry,
    original: &InboundEmail,
    reply: Reply,
) -> Result<ReplyResult> {
    let delivery = bonds.get(EMAILS).ok_or(InboundError::NotConfigured)?;
    let to = parse_reply_address(&original.from)?;
    let from = reply
        .from
        .as_deref()
        .or_else(|| original.to.first().map(String::as_str))
        .ok_or(InboundError::InvalidReply)?;
    let from = parse_reply_address(from)?;
    let mut headers = HeaderMap::new();
    if let Some(message_id) = &original.message_id {
        let reply_id = format!("<{message_id}>");
        let mut references = original
            .references
            .iter()
            .flatten()
            .map(|reference| format!("<{reference}>"))
            .collect::<Vec<_>>();
        references.push(reply_id.clone());
        headers.insert("in-reply-to", as_header(&reply_id)?);
        headers.insert("references", as_header(&references.join(" "))?);
    }
    for (key, value) in reply.headers.into_iter().flatten() {
        let key = HeaderName::from_bytes(key.as_bytes()).map_err(|_| InboundError::InvalidReply)?;
        headers.insert(key, as_header(&value)?);
    }
    let attachments = reply
        .attachments
        .into_iter()
        .flatten()
        .map(|attachment| {
            let bytes = decode_attachment(&attachment.content_base64)?;
            Ok(OutboundAttachment {
                filename: attachment.name,
                content: Content::Bytes(bytes),
                content_type: Some(attachment.content_type),
                encoding: None,
                cid: attachment.content_id,
            })
        })
        .collect::<Result<Vec<_>>>()?;

    let result = delivery
        .send_mail_with_headers(
            Message {
                from,
                to: Recipients::One(to),
                cc: None,
                bcc: None,
                reply_to: None,
                subject: reply
                    .subject
                    .unwrap_or_else(|| format!("Re: {}", original.subject)),
                text: reply.text_body,
                html: reply.html_body,
                attachments,
                subject_key: None,
                text_key: None,
                html_key: None,
            },
            headers,
        )
        .await
        .map_err(InboundError::Delivery)?;
    Ok(ReplyResult {
        id: result.message_id.unwrap_or_default(),
    })
}

fn parse_reply_address(raw: &str) -> Result<Address> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains(['\r', '\n']) {
        return Err(InboundError::InvalidReply);
    }
    if let Some(open) = trimmed.rfind('<') {
        if !trimmed.ends_with('>') {
            return Err(InboundError::InvalidReply);
        }
        let address = trimmed[open + 1..trimmed.len() - 1].trim();
        if address.is_empty()
            || address.contains(['<', '>'])
            || address.chars().any(char::is_whitespace)
        {
            return Err(InboundError::InvalidReply);
        }
        let display = unquote_display_name(trimmed[..open].trim());
        if display.is_empty() {
            return Ok(Address::Plain(address.to_owned()));
        }
        return Ok(Address::Named {
            name: Some(display),
            address: address.to_owned(),
        });
    }
    if trimmed.contains('>') {
        return Err(InboundError::InvalidReply);
    }
    Ok(Address::Plain(trimmed.to_owned()))
}

fn unquote_display_name(raw: &str) -> String {
    if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
        let inner = &raw[1..raw.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\'
                && let Some(escaped) = chars.next()
            {
                out.push(escaped);
                continue;
            }
            out.push(ch);
        }
        return out.trim().to_owned();
    }
    raw.to_owned()
}

fn as_header(value: &str) -> Result<HeaderValue> {
    HeaderValue::from_str(value).map_err(|_| InboundError::InvalidReply)
}

fn decode_attachment(content: &str) -> Result<Vec<u8>> {
    const CONFIG: GeneralPurposeConfig =
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent);
    const STANDARD: GeneralPurpose = GeneralPurpose::new(&alphabet::STANDARD, CONFIG);
    const URL_SAFE: GeneralPurpose = GeneralPurpose::new(&alphabet::URL_SAFE, CONFIG);
    let symbols = if content.bytes().any(|byte| byte.is_ascii_whitespace()) {
        Cow::Owned(
            content
                .bytes()
                .filter(|byte| !byte.is_ascii_whitespace())
                .collect(),
        )
    } else {
        Cow::Borrowed(content.as_bytes())
    };
    STANDARD
        .decode(&symbols)
        .or_else(|_| URL_SAFE.decode(&symbols))
        .map_err(|_| InboundError::InvalidReply)
}
