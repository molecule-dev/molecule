//! Mailgun Routes inbound email.

use std::{borrow::Cow, collections::BTreeMap, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use http::HeaderMap;
use molecule_api::{
    bond::Registry,
    email_inbound::{
        Attachment, Header, InboundEmail, InboundEmailProvider, InboundError, Payload, Reply,
        ReplyResult, Result, dispatch_bonded_reply,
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
            .and_then(|value| decimal_prefix(&value).and_then(|prefix| prefix.parse().ok()));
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
            .and_then(decimal_prefix)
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
        dispatch_bonded_reply(&self.bonds, original, reply).await
    }
}

fn fields(payload: Payload<'_>) -> Result<Fields<'_>> {
    match payload {
        Payload::Raw(input) if input.len() > MAX_BYTES => Err(InboundError::TooLarge),
        Payload::Raw(input) => {
            let mut fields = Fields::new();
            for (name, value) in form_urlencoded::parse(input) {
                fields.entry(name).or_insert(value);
            }
            Ok(fields)
        }
        Payload::Fields(input) => {
            let mut result = Fields::new();
            let mut length = 0_usize;
            for (name, value) in input {
                if value.is_null() {
                    continue;
                }
                let value = field_text(value, 0)?;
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

fn field_text(value: &Value, depth: usize) -> Result<Cow<'_, str>> {
    if depth > 128 {
        return Err(InboundError::TooLarge);
    }
    Ok(match value {
        Value::Null => Cow::Borrowed(""),
        Value::Bool(true) => Cow::Borrowed("true"),
        Value::Bool(false) => Cow::Borrowed("false"),
        Value::Number(number) => Cow::Owned(
            ryu_js::Buffer::new()
                .format(number.as_f64().ok_or(InboundError::InvalidPayload)?)
                .to_owned(),
        ),
        Value::String(value) => Cow::Borrowed(value),
        Value::Object(_) => Cow::Borrowed("[object Object]"),
        Value::Array(values) => {
            let mut result = String::new();
            for (index, value) in values.iter().enumerate() {
                let field = field_text(value, depth + 1)?;
                if result.len().saturating_add(field.len()).saturating_add(1) > MAX_BYTES {
                    return Err(InboundError::TooLarge);
                }
                if index > 0 {
                    result.push(',');
                }
                result.push_str(&field);
            }
            Cow::Owned(result)
        }
    })
}

fn decimal_prefix(value: &str) -> Option<&str> {
    let value = value.trim_start_matches(|character: char| {
        (character.is_whitespace() && character != '\u{0085}') || character == '\u{feff}'
    });
    let digits = value.strip_prefix(['+', '-']).unwrap_or(value);
    let length = digits.bytes().take_while(u8::is_ascii_digit).count();
    (length > 0).then(|| &value[..value.len() - digits.len() + length])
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
        let name = name.to_lowercase();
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
        .and_then(|count| decimal_prefix(count))
        .and_then(|count| count.parse::<usize>().ok())
        .unwrap_or(0);
    let mut indexed = fields
        .iter()
        .filter_map(|(key, value)| {
            let suffix = key.strip_prefix("attachment-")?;
            if suffix.starts_with('0') || !suffix.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            let index = suffix.parse::<usize>().ok()?;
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
