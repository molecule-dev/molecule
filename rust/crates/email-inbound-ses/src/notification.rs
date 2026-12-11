use std::collections::{BTreeMap, btree_map::Entry};

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use chrono::{DateTime, Utc};
use molecule_api::email_inbound::{Header, InboundEmail, InboundError, Payload, Result};
use serde::Deserialize;

use crate::mime::{MimeOverrides, parse_raw_mime};

const MAX_NOTIFICATION_BYTES: usize = 2 * 1024 * 1024;

#[derive(Clone, Debug, Eq, PartialEq, Deserialize)]
pub enum NotificationKind {
    Notification,
    SubscriptionConfirmation,
    UnsubscribeConfirmation,
}

impl NotificationKind {
    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            Self::Notification => "Notification",
            Self::SubscriptionConfirmation => "SubscriptionConfirmation",
            Self::UnsubscribeConfirmation => "UnsubscribeConfirmation",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Notification {
    #[serde(rename = "Type")]
    pub kind: NotificationKind,
    pub message_id: String,
    pub message: String,
    pub timestamp: String,
    pub signature: String,
    pub signature_version: String,
    #[serde(rename = "SigningCertURL")]
    pub signing_cert_url: String,
    pub topic_arn: Option<String>,
    pub subject: Option<String>,
    #[serde(rename = "SubscribeURL")]
    pub subscribe_url: Option<String>,
    #[serde(rename = "UnsubscribeURL")]
    pub unsubscribe_url: Option<String>,
    pub token: Option<String>,
}

fn deserialize_null_default<'de, D, T>(deserializer: D) -> std::result::Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Deserialize)]
struct SesMessage {
    mail: Mail,
    content: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Mail {
    message_id: String,
    timestamp: DateTime<Utc>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    source: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    destination: Vec<String>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    headers: Vec<Option<MailHeader>>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    common_headers: CommonHeaders,
}

#[derive(Deserialize)]
struct MailHeader {
    name: Option<String>,
    value: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommonHeaders {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    from: Vec<String>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    to: Vec<String>,
    cc: Option<Vec<String>>,
    subject: Option<String>,
    message_id: Option<String>,
    in_reply_to: Option<String>,
    references: Option<String>,
}

impl Notification {
    pub(crate) fn parse(input: Payload<'_>) -> Result<Self> {
        match input {
            Payload::Raw(body) if body.len() > MAX_NOTIFICATION_BYTES => {
                Err(InboundError::TooLarge)
            }
            Payload::Raw(body) => {
                serde_json::from_slice(body).map_err(|_| InboundError::InvalidPayload)
            }
            Payload::Fields(fields) => {
                serde::Deserialize::deserialize(serde_json::Value::Object(fields.clone()))
                    .map_err(|_| InboundError::InvalidPayload)
            }
        }
    }

    pub(crate) fn email(self) -> Result<InboundEmail> {
        if self.kind != NotificationKind::Notification {
            let mut headers = BTreeMap::new();
            if let Some(url) = self.subscribe_url {
                headers.insert("x-sns-subscribe-url".to_owned(), Header::Single(url));
            }
            return Ok(InboundEmail {
                id: self.message_id,
                from: String::new(),
                to: Vec::new(),
                cc: None,
                subject: format!("__sns:{}", self.kind.as_str()),
                text_body: None,
                html_body: None,
                attachments: None,
                headers,
                received_at: self
                    .timestamp
                    .parse()
                    .map_err(|_| InboundError::InvalidPayload)?,
                message_id: None,
                in_reply_to: None,
                references: None,
            });
        }
        let message: SesMessage =
            serde_json::from_str(&self.message).map_err(|_| InboundError::InvalidPayload)?;
        if let Some(content) = message.content.filter(|value| !value.is_empty()) {
            let raw = decode_base64(&content).ok_or(InboundError::InvalidPayload)?;
            let Mail {
                message_id,
                timestamp,
                ..
            } = message.mail;
            let mut email = parse_raw_mime(
                &raw,
                MimeOverrides {
                    id: Some(message_id.clone()),
                    received_at: Some(timestamp),
                },
            )?;
            if email.message_id.is_none() {
                email.message_id = Some(message_id);
            }
            return Ok(email);
        }
        Ok(message.mail.into())
    }
}

impl From<Mail> for InboundEmail {
    fn from(mail: Mail) -> Self {
        let common = mail.common_headers;
        let mut headers = BTreeMap::new();
        for header in mail.headers.into_iter().flatten() {
            if let (Some(name), Some(value)) = (header.name, header.value) {
                append_header(&mut headers, name.to_ascii_lowercase(), value);
            }
        }
        for (name, value) in [
            ("subject", common.subject.as_ref()),
            ("message-id", common.message_id.as_ref()),
            ("in-reply-to", common.in_reply_to.as_ref()),
            ("references", common.references.as_ref()),
        ] {
            if let Some(value) = value {
                headers
                    .entry(name.to_owned())
                    .or_insert_with(|| Header::Single(value.clone()));
            }
        }
        let references = common
            .references
            .as_deref()
            .unwrap_or_default()
            .split_whitespace()
            .filter_map(unwrap_id)
            .collect::<Vec<_>>();
        Self {
            message_id: Some(
                common
                    .message_id
                    .as_deref()
                    .and_then(unwrap_id)
                    .unwrap_or_else(|| mail.message_id.clone()),
            ),
            id: mail.message_id,
            from: common.from.into_iter().next().unwrap_or(mail.source),
            to: if common.to.is_empty() {
                mail.destination
            } else {
                common.to
            },
            cc: common.cc.filter(|values| !values.is_empty()),
            subject: common.subject.unwrap_or_default(),
            text_body: None,
            html_body: None,
            attachments: None,
            headers,
            received_at: mail.timestamp,
            in_reply_to: common.in_reply_to.as_deref().and_then(unwrap_id),
            references: (!references.is_empty()).then_some(references),
        }
    }
}

pub(crate) fn append_header(headers: &mut BTreeMap<String, Header>, name: String, value: String) {
    match headers.entry(name) {
        Entry::Vacant(entry) => {
            entry.insert(Header::Single(value));
        }
        Entry::Occupied(mut entry) => match entry.get_mut() {
            Header::Single(previous) => {
                let original = std::mem::take(previous);
                entry.insert(Header::Multiple(vec![original, value]));
            }
            Header::Multiple(values) => values.push(value),
        },
    }
}

pub(crate) fn unwrap_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix('<').unwrap_or(trimmed);
    let id = stripped.strip_suffix('>').unwrap_or(stripped);
    (!id.is_empty()).then(|| id.to_owned())
}

/// Strip surrounding angle brackets from a Message-ID value, returning `None` for empty inputs.
pub fn unwrap_message_id(raw: Option<&str>) -> Option<String> {
    raw.and_then(unwrap_id)
}

/// Split a whitespace-separated `References` header into individual message-id tokens.
pub fn split_references(value: Option<&str>) -> Vec<String> {
    value
        .unwrap_or_default()
        .split_whitespace()
        .map(str::to_owned)
        .collect()
}

pub(crate) fn decode_base64(value: &str) -> Option<Vec<u8>> {
    let compact: String = value
        .chars()
        .filter(|ch| !ch.is_ascii_whitespace())
        .collect();
    STANDARD
        .decode(&compact)
        .or_else(|_| STANDARD_NO_PAD.decode(&compact))
        .ok()
}
