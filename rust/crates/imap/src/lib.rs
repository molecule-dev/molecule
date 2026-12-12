//! An application-owned IMAP session with UID-scoped mailbox operations.

mod client;
mod message;
mod transport;

use std::{collections::BTreeMap, time::Duration};

use chrono::{DateTime, Utc};
use molecule_api::secrets::SecretValue;
use rustls::pki_types::CertificateDer;
use serde::Serialize;

pub use client::{ImapClient, connect_imap};
pub use message::parse_headers;

pub enum ImapAuth {
    Password {
        user: String,
        password: SecretValue,
    },
    OAuth2 {
        user: String,
        access_token: SecretValue,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TransportSecurity {
    ImplicitTls,
    StartTls,
    LoopbackFixture,
}

pub struct ImapConfig {
    pub host: String,
    pub port: u16,
    pub security: TransportSecurity,
    pub auth: ImapAuth,
    pub extra_trust_roots: Vec<CertificateDer<'static>>,
    pub timeout: Duration,
}

impl ImapConfig {
    pub fn new(host: impl Into<String>, port: u16, auth: ImapAuth) -> Self {
        Self {
            host: host.into(),
            port,
            security: if port == 993 {
                TransportSecurity::ImplicitTls
            } else {
                TransportSecurity::StartTls
            },
            auth,
            extra_trust_roots: Vec::new(),
            timeout: Duration::from_secs(30),
        }
    }
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImapFolder {
    pub path: String,
    pub name: String,
    pub delimiter: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub special_use: Option<String>,
    pub subscribed: bool,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize)]
pub struct ImapAddress {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub address: String,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSummary {
    pub uid: u32,
    pub from: Vec<ImapAddress>,
    pub to: Vec<ImapAddress>,
    pub subject: String,
    pub date: String,
    pub has_attachments: bool,
    pub flags: Vec<String>,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    pub content_type: String,
    pub content: Vec<u8>,
    pub size: usize,
    pub inline: bool,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize)]
#[serde(untagged)]
pub enum HeaderValue {
    Single(String),
    Multiple(Vec<String>),
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FullMessage {
    pub uid: u32,
    pub from: Vec<ImapAddress>,
    pub to: Vec<ImapAddress>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub cc: Vec<ImapAddress>,
    pub subject: String,
    pub date: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    pub attachments: Vec<Attachment>,
    pub headers: BTreeMap<String, HeaderValue>,
}

pub struct ListMessagesOptions {
    pub folder: String,
    pub limit: usize,
    pub offset: usize,
    pub since: Option<DateTime<Utc>>,
    pub search: Option<String>,
}

impl ListMessagesOptions {
    pub fn new(folder: impl Into<String>) -> Self {
        Self {
            folder: folder.into(),
            limit: 50,
            offset: 0,
            since: None,
            search: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub enum ImapError {
    #[error("IMAP authentication failed")]
    AuthFailed,
    #[error("IMAP connection failed")]
    ConnectionFailed,
    #[error("IMAP folder not found")]
    FolderNotFound,
    #[error("IMAP message not found")]
    MessageNotFound,
    #[error("IMAP client is disconnected")]
    NotConnected,
    #[error("no IMAP folder is selected")]
    NoFolderSelected,
    #[error("IMAP protocol operation failed")]
    ProtocolError,
}

impl ImapError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::AuthFailed => "auth-failed",
            Self::ConnectionFailed => "connection-failed",
            Self::FolderNotFound => "folder-not-found",
            Self::MessageNotFound => "message-not-found",
            Self::NotConnected => "not-connected",
            Self::NoFolderSelected => "no-folder-selected",
            Self::ProtocolError => "protocol-error",
        }
    }
}

type Result<T> = std::result::Result<T, ImapError>;
