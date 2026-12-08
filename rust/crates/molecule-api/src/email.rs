//! Email transport traits and normalized message types.

use std::fmt;
use std::future::Future;
use std::pin::Pin;

use serde::{Deserialize, Serialize};

use crate::bond::Category;

/// The transactional email transport category.
pub const EMAILS: Category<dyn EmailTransport> = Category::new("emails");

/// A plain address or an address with a display name.
#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Address {
    Plain(String),
    Named {
        name: Option<String>,
        address: String,
    },
}

impl Address {
    /// Address string as supplied by the caller.
    pub fn as_str(&self) -> &str {
        match self {
            Self::Plain(address) | Self::Named { address, .. } => address,
        }
    }
}

/// A single address or a list of addresses.
#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Recipients {
    One(Address),
    Many(Vec<Address>),
}

impl Recipients {
    pub fn as_slice(&self) -> &[Address] {
        match self {
            Self::One(address) => std::slice::from_ref(address),
            Self::Many(addresses) => addresses,
        }
    }
}

/// Text, already-decoded attachment bytes, or encoded text.
#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Content {
    Text(String),
    Bytes(Vec<u8>),
}

/// A MIME attachment that can be delivered inline with a content ID.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub filename: String,
    pub content: Content,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cid: Option<String>,
}

/// A normalized transactional email request.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub from: Address,
    pub to: Recipients,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cc: Option<Recipients>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bcc: Option<Recipients>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<Address>,
    pub subject: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Attachment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html_key: Option<String>,
}

/// Recipient and delivery metadata reported by the provider.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
    pub accepted: Vec<String>,
    pub rejected: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response: Option<String>,
}

/// Stable email error codes without credentials or unredacted vendor content.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EmailError {
    InvalidConfig,
    InvalidMessage,
    ConnectionFailed,
    AuthFailed,
    TlsRequired,
    SendFailed,
    Timeout,
    Disconnected,
}

impl fmt::Display for EmailError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidConfig => "invalid-config",
            Self::InvalidMessage => "invalid-message",
            Self::ConnectionFailed => "connection-failed",
            Self::AuthFailed => "auth-failed",
            Self::TlsRequired => "tls-required",
            Self::SendFailed => "send-failed",
            Self::Timeout => "timeout",
            Self::Disconnected => "disconnected",
        })
    }
}

impl std::error::Error for EmailError {}

/// An object-safe email delivery operation.
pub type SendFuture<'a> = Pin<Box<dyn Future<Output = Result<SendResult, EmailError>> + Send + 'a>>;

/// A provider that can accept a new email for delivery.
pub trait EmailTransport: Send + Sync {
    fn send_mail(&self, message: Message) -> SendFuture<'_>;

    /// Deliver mail carrying additional MIME headers such as threading information.
    fn send_mail_with_headers(&self, message: Message, headers: http::HeaderMap) -> SendFuture<'_> {
        if headers.is_empty() {
            self.send_mail(message)
        } else {
            Box::pin(async { Err(EmailError::InvalidMessage) })
        }
    }
}
