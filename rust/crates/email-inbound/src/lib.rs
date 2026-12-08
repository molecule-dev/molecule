//! Mailgun Routes inbound email.

use std::{borrow::Cow, collections::BTreeMap, sync::Arc};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use http::{HeaderMap, HeaderName, HeaderValue};
use molecule_api::{
    bond::Registry,
    email::{Address, Attachment as OutboundAttachment, Content, EMAILS, Message, Recipients},
    email_inbound::{
        Attachment, Header, InboundEmail, InboundEmailProvider, InboundError, Payload, Reply,
        ReplyResult, Result,
    },
    secrets::SecretValue,
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use url::form_urlencoded;

const MAX_BYTES: usize = 64 * 1024 * 1024;
const DEFAULT_REPLAY_WINDOW_SECONDS: u64 = 300;

type Fields<'a> = BTreeMap<Cow<'a, str>, Cow<'a, str>>;

pub struct MailgunInbound {
    signing_key: Option<SecretValue>,
    replay_window_seconds: u64,
    bonds: Arc<Registry>,
}

impl MailgunInbound {
    pub fn new(
        signing_key: Option<SecretValue>,
        replay_window_seconds: Option<u64>,
        bonds: Arc<Registry>,
    ) -> Self {
        Self {
            signing_key,
            replay_window_seconds: replay_window_seconds
                .filter(|window| *window > 0)
                .unwrap_or(DEFAULT_REPLAY_WINDOW_SECONDS),
            bonds,
        }
    }

    pub fn from_environment(bonds: Arc<Registry>) -> Self {
        let key = ["MAILGUN_SIGNING_KEY", "MAILGUN_API_KEY"]
            .into_iter()
            .find_map(|slot| std::env::var(slot).ok().filter(|key| !key.is_empty()))
            .map(SecretValue::new);
        let window = std::env::var("MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS")
            .ok()
            .and_then(|value| value.parse::<u64>().ok());
        Self::new(key, window, bonds)
    }

    fn verify_at(&self, input: &[u8], now: i64) -> Result<bool> {
        let key = self
            .signing_key
            .as_ref()
            .map(SecretValue::expose)
            .filter(|key| !key.is_empty())
            .ok_or(InboundError::NotConfigured)?;
        if input.len() > MAX_BYTES {
            return Ok(false);
        }
        let mut signed = BTreeMap::new();
        for (name, field) in form_urlencoded::parse(input) {
            if matches!(name.as_ref(), "timestamp" | "token" | "signature")
                && signed.insert(name, field).is_some()
            {
                return Ok(false);
            }
        }
        let Some(timestamp) = signed.get("timestamp") else {
            return Ok(false);
        };
        let Some(token) = signed.get("token").filter(|token| !token.is_empty()) else {
            return Ok(false);
        };
        let Some(signature) = signed.get("signature") else {
            return Ok(false);
        };
        let Ok(seconds) = timestamp.parse::<i64>() else {
            return Ok(false);
        };
        if now.abs_diff(seconds) > self.replay_window_seconds {
            return Ok(false);
        }
        let mut decoded = [0_u8; 32];
        if hex::decode_to_slice(signature.as_ref(), &mut decoded).is_err() {
            return Ok(false);
        }
        let mut verifier = Hmac::<Sha256>::new_from_slice(key.as_bytes())
            .map_err(|_| InboundError::NotConfigured)?;
        verifier.update(timestamp.as_bytes());
        verifier.update(token.as_bytes());
        Ok(verifier.verify_slice(&decoded).is_ok())
    }
}

#[async_trait]
impl InboundEmailProvider for MailgunInbound {
    async fn parse_webhook(&self, _: &HeaderMap, body: Payload<'_>) -> Result<InboundEmail> {
        let fields = fields(body)?;
        let get = |key| fields.get(key).map(Cow::as_ref);
        let headers = message_headers(get("message-headers"));
        let message_id = unwrap_id(get("Message-Id").or_else(|| get("message-id")));
        let in_reply_to = unwrap_id(get("In-Reply-To").or_else(|| get("in-reply-to")));
        let references = get("References")
            .or_else(|| get("references"))
            .unwrap_or_default()
            .split_whitespace()
            .filter_map(|raw| unwrap_id(Some(raw)))
            .collect::<Vec<_>>();
        let from = get("From")
            .or_else(|| get("from"))
            .or_else(|| get("sender"))
            .unwrap_or_default();
        let subject = get("Subject")
            .or_else(|| get("subject"))
            .unwrap_or_default();
        let id = message_id.clone().unwrap_or_else(|| {
            fallback_id(from, headers.get("date").and_then(Header::first), subject)
        });
        let received_at = get("timestamp")
            .and_then(|timestamp| timestamp.parse().ok())
            .and_then(|seconds| DateTime::<Utc>::from_timestamp(seconds, 0))
            .unwrap_or_else(Utc::now);
        let cc = split_addresses(get("Cc").or_else(|| get("cc")).unwrap_or_default());
        let attachments = attachments(&fields);
        Ok(InboundEmail {
            id,
            from: from.to_owned(),
            to: split_addresses(
                get("To")
                    .or_else(|| get("to"))
                    .or_else(|| get("recipient"))
                    .unwrap_or_default(),
            ),
            cc: (!cc.is_empty()).then_some(cc),
            subject: subject.to_owned(),
            text_body: get("body-plain").map(str::to_owned),
            html_body: get("body-html").map(str::to_owned),
            attachments: (!attachments.is_empty()).then_some(attachments),
            headers,
            received_at,
            message_id,
            in_reply_to,
            references: (!references.is_empty()).then_some(references),
        })
    }

    async fn verify_signature(&self, _: &HeaderMap, body: &[u8]) -> Result<bool> {
        self.verify_at(body, Utc::now().timestamp())
    }

    fn supports_reply(&self) -> bool {
        true
    }

    async fn reply_to(&self, original: &InboundEmail, reply: Reply) -> Result<ReplyResult> {
        let delivery = self.bonds.get(EMAILS).ok_or(InboundError::NotConfigured)?;
        let from = reply
            .from
            .or_else(|| original.to.first().cloned())
            .filter(|from| !from.is_empty())
            .ok_or(InboundError::InvalidReply)?;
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
            let key =
                HeaderName::from_bytes(key.as_bytes()).map_err(|_| InboundError::InvalidReply)?;
            headers.insert(key, as_header(&value)?);
        }
        let attachments = reply
            .attachments
            .into_iter()
            .flatten()
            .map(|attachment| {
                let bytes = STANDARD
                    .decode(&attachment.content_base64)
                    .map_err(|_| InboundError::InvalidReply)?;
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
                    from: Address::Plain(from),
                    to: Recipients::One(Address::Plain(original.from.clone())),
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
}

fn as_header(value: &str) -> Result<HeaderValue> {
    HeaderValue::from_str(value).map_err(|_| InboundError::InvalidReply)
}

fn fields(payload: Payload<'_>) -> Result<Fields<'_>> {
    match payload {
        Payload::Raw(input) if input.len() > MAX_BYTES => Err(InboundError::TooLarge),
        Payload::Raw(input) => Ok(form_urlencoded::parse(input).collect()),
        Payload::Fields(input) => {
            let mut result = Fields::new();
            let mut length = 0_usize;
            for (name, value) in input {
                let value = match value {
                    Value::String(value) => Cow::Borrowed(value.as_str()),
                    Value::Bool(_) | Value::Number(_) => Cow::Owned(value.to_string()),
                    _ => continue,
                };
                length = length
                    .saturating_add(name.len())
                    .saturating_add(value.len());
                if length > MAX_BYTES {
                    return Err(InboundError::TooLarge);
                }
                result.insert(Cow::Borrowed(name), value);
            }
            Ok(result)
        }
    }
}

fn split_addresses(value: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut quote = false;
    let mut escape = false;
    let mut depth = 0_usize;
    let mut start = 0;
    for (index, character) in value.char_indices() {
        if character == '"' && !escape {
            quote = !quote;
        } else if !quote {
            match character {
                '<' => depth += 1,
                '>' => depth = depth.saturating_sub(1),
                ',' if depth == 0 => {
                    let field = value[start..index].trim();
                    if !field.is_empty() {
                        result.push(field.to_owned());
                    }
                    start = index + 1;
                }
                _ => {}
            }
        }
        escape = character == '\\' && !escape;
    }
    let field = value[start..].trim();
    if !field.is_empty() {
        result.push(field.to_owned());
    }
    result
}

fn message_headers(input: Option<&str>) -> BTreeMap<String, Header> {
    let Some(rows) = input.and_then(|input| serde_json::from_str::<Vec<Value>>(input).ok()) else {
        return BTreeMap::new();
    };
    let mut headers = BTreeMap::new();
    for row in rows {
        let Some((name, value)) = row
            .get(0)
            .and_then(Value::as_str)
            .zip(row.get(1).and_then(Value::as_str))
        else {
            continue;
        };
        let name = name.to_ascii_lowercase();
        match headers.get_mut(&name) {
            None => {
                headers.insert(name, Header::Single(value.to_owned()));
            }
            Some(header @ Header::Single(_)) => {
                if let Header::Single(previous) = header {
                    *header = Header::Multiple(vec![std::mem::take(previous), value.to_owned()]);
                }
            }
            Some(Header::Multiple(values)) => values.push(value.to_owned()),
        }
    }
    headers
}

fn unwrap_id(value: Option<&str>) -> Option<String> {
    let value = value?.trim();
    let id = value
        .strip_prefix('<')
        .and_then(|value| value.strip_suffix('>'))
        .unwrap_or(value);
    (!id.is_empty()).then(|| id.to_owned())
}

fn fallback_id(from: &str, date: Option<&str>, subject: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(from.as_bytes());
    hash.update([0]);
    hash.update(date.unwrap_or_default().as_bytes());
    hash.update([0]);
    hash.update(subject.as_bytes());
    format!("mailgun-{}", hex::encode(&hash.finalize()[..16]))
}

fn attachments(fields: &Fields<'_>) -> Vec<Attachment> {
    let declared = fields
        .get("attachment-count")
        .and_then(|count| count.parse::<usize>().ok())
        .unwrap_or(0);
    let mut indexed = fields
        .iter()
        .filter_map(|(key, value)| {
            let index = key.strip_prefix("attachment-")?.parse::<usize>().ok()?;
            (index > 0 && index <= declared).then_some((index, value))
        })
        .collect::<Vec<_>>();
    indexed.sort_unstable_by_key(|(index, _)| *index);
    indexed
        .into_iter()
        .filter_map(|(index, raw)| {
            let value = serde_json::from_str::<Map<String, Value>>(raw).ok()?;
            let lookup = |key| value.get(key).and_then(Value::as_str).map(str::to_owned);
            Some(Attachment {
                name: lookup("name").unwrap_or_else(|| format!("attachment-{index}")),
                content_type: lookup("content-type")
                    .unwrap_or_else(|| "application/octet-stream".to_owned()),
                content_base64: lookup("content").unwrap_or_default(),
                size_bytes: value.get("size").and_then(Value::as_u64),
                content_id: lookup("content-id"),
            })
        })
        .collect()
}
