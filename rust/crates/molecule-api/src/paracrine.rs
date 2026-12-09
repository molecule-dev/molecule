//! Typed local mailboxes with explicit read receipts and retention.

use std::{fmt, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize, Serializer};

use crate::bond::{Category, MissingBond, Registry};

pub const PARACRINE: Category<dyn Store> = Category::new("paracrine");
pub const BROADCAST: &str = "*";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    InvalidIdentity,
    Unavailable,
    CorruptStore,
    LimitExceeded,
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidIdentity => "invalid mailbox or message identity",
            Self::Unavailable => "local mailbox store is unavailable",
            Self::CorruptStore => "local mailbox store has invalid records",
            Self::LimitExceeded => "local mailbox operation exceeded its size bound",
        })
    }
}

impl std::error::Error for Error {}

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(try_from = "String", into = "String")]
pub struct AgentId(String);

impl AgentId {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for AgentId {
    type Error = Error;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        validate_flat(&value, b"_.:@-")?;
        Ok(Self(value))
    }
}

impl From<AgentId> for String {
    fn from(value: AgentId) -> Self {
        value.0
    }
}

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(try_from = "String", into = "String")]
pub struct MessageId(String);

impl MessageId {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for MessageId {
    type Error = Error;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        validate_flat(&value, b"-")?;
        Ok(Self(value))
    }
}

impl From<MessageId> for String {
    fn from(value: MessageId) -> Self {
        value.0
    }
}

fn validate_flat(value: &str, punctuation: &[u8]) -> Result<(), Error> {
    if !(1..=128).contains(&value.len())
        || !value.as_bytes()[0].is_ascii_alphanumeric()
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || punctuation.contains(&byte))
    {
        return Err(Error::InvalidIdentity);
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(try_from = "String", into = "String")]
pub enum Recipient {
    Agent(AgentId),
    Broadcast,
}

impl Recipient {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Agent(id) => id.as_str(),
            Self::Broadcast => BROADCAST,
        }
    }
}

impl TryFrom<String> for Recipient {
    type Error = Error;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        if value == BROADCAST {
            return Ok(Self::Broadcast);
        }
        Ok(Self::Agent(AgentId::try_from(value)?))
    }
}

impl From<Recipient> for String {
    fn from(value: Recipient) -> Self {
        match value {
            Recipient::Agent(id) => id.into(),
            Recipient::Broadcast => BROADCAST.to_owned(),
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendInput {
    pub from: AgentId,
    pub to: Recipient,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: MessageId,
    #[serde(flatten)]
    pub content: SendInput,
    #[serde(serialize_with = "iso_milliseconds")]
    pub sent_at: DateTime<Utc>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    #[serde(rename = "for")]
    pub recipient: AgentId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since: Option<DateTime<Utc>>,
    #[serde(default)]
    pub unread_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject_prefix: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub message_id: MessageId,
    pub by: String,
    pub at: ReceiptTime,
}

/// A typed receipt instant or the original timestamp text in a legacy mailbox.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(untagged)]
pub enum ReceiptTime {
    Instant(#[serde(serialize_with = "iso_milliseconds")] DateTime<Utc>),
    Legacy(String),
}

impl fmt::Display for ReceiptTime {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Instant(instant) => {
                formatter.write_str(&instant.to_rfc3339_opts(SecondsFormat::Millis, true))
            }
            Self::Legacy(original) => formatter.write_str(original),
        }
    }
}

fn iso_milliseconds<S: Serializer>(
    instant: &DateTime<Utc>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&instant.to_rfc3339_opts(SecondsFormat::Millis, true))
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Purge {
    pub before: DateTime<Utc>,
    #[serde(default)]
    pub include_receipts: bool,
}

#[async_trait]
pub trait Store: Send + Sync {
    fn name(&self) -> &str;
    async fn send(&self, input: SendInput) -> Result<Message, Error>;
    async fn receive(&self, query: Query) -> Result<Vec<Message>, Error>;
    async fn ack(&self, message_id: &MessageId, by: &AgentId) -> Result<(), Error>;
    async fn reads(&self, message_id: &MessageId) -> Result<Vec<Receipt>, Error>;
    async fn purge(&self, options: Purge) -> Result<u64, Error>;
}

pub fn provider(bonds: &Registry) -> Result<Arc<dyn Store>, MissingBond> {
    bonds.require(PARACRINE)
}
