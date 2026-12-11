//! AgentMail inbound mail and threaded replies, with raw-bytes Svix verification.

mod api;

use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Mutex;

use async_trait::async_trait;
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use http::HeaderMap;
use indexmap::IndexMap;
use molecule_api::{
    email_inbound::{
        Attachment, Header, InboundEmail, InboundEmailProvider, InboundError, Payload, Reply,
        ReplyResult, Result,
    },
    secrets::{Definition, Definitions, SecretValue},
};
use serde_json::{Map, Value};
use sha2::Sha256;

use api::AgentApi;

const DEFAULT_API: &str = "https://api.agentmail.to";
const DEFAULT_WINDOW_SECONDS: u64 = 300;
const INBOX_MEMO_LIMIT: usize = 1000;
const MAX_WEBHOOK_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug)]
pub struct AgentMailOptions {
    pub api_key: Option<SecretValue>,
    pub webhook_secret: Option<SecretValue>,
    pub base_url: String,
    pub inbox_id: Option<String>,
    pub replay_window_seconds: u64,
    /// Permit attachment downloads from these exact sockets in local deployments.
    pub trusted_download_sockets: Vec<SocketAddr>,
}

impl Default for AgentMailOptions {
    fn default() -> Self {
        Self {
            api_key: None,
            webhook_secret: None,
            base_url: DEFAULT_API.to_owned(),
            inbox_id: None,
            replay_window_seconds: DEFAULT_WINDOW_SECONDS,
            trusted_download_sockets: Vec::new(),
        }
    }
}

pub struct AgentMailInbound {
    api: AgentApi,
    webhook_secret: Option<SecretValue>,
    replay_window_seconds: u64,
    inbox_id: Option<String>,
    inbox_by_message: Mutex<IndexMap<String, String>>,
}

impl AgentMailInbound {
    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(Definition {
            help_url: Some("https://console.agentmail.to".to_owned()),
            example: Some("am_...".to_owned()),
            ..Definition::required(
                "AGENTMAIL_API_KEY",
                "AgentMail API key — AgentMail console → create an account and generate an API key from the dashboard.",
            )
        });
        definitions.register(Definition {
            help_url: Some("https://docs.agentmail.to/webhook-verification".to_owned()),
            example: Some("whsec_...".to_owned()),
            ..Definition::required(
                "AGENTMAIL_WEBHOOK_SECRET",
                "AgentMail webhook signing secret — The `secret` returned when the webhook is created (also readable from the console); verifies inbound webhook signatures.",
            )
        });
        definitions.register(Definition {
            required: false,
            help_url: Some("https://docs.agentmail.to/api-reference/inboxes/create".to_owned()),
            ..Definition::required(
                "AGENTMAIL_INBOX_ID",
                "AgentMail inbox ID — The `inbox_id` of the inbox that receives mail; when set, webhooks for other inboxes are rejected and replies are sent from this inbox.",
            )
        });
        definitions.register(Definition {
            required: false,
            example: Some(DEFAULT_API.to_owned()),
            default: Some(SecretValue::new(DEFAULT_API)),
            ..Definition::required(
                "AGENTMAIL_BASE_URL",
                "AgentMail API base URL — Only set for a regional endpoint (EU: https://api.agentmail.eu); the default is fine.",
            )
        });
        definitions.register(Definition {
            required: false,
            example: Some(DEFAULT_WINDOW_SECONDS.to_string()),
            ..Definition::required(
                "AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS",
                "AgentMail inbound replay window — Max age (seconds) of accepted inbound webhook signatures — replay protection; the default is fine.",
            )
        });
    }

    pub fn new(options: AgentMailOptions) -> Result<Self> {
        let api = AgentApi::new(
            options.api_key,
            &options.base_url,
            options.trusted_download_sockets,
        )?;
        let inbox_id = options
            .inbox_id
            .and_then(|inbox| nonempty(&inbox).map(str::to_owned));
        Ok(Self {
            api,
            webhook_secret: options.webhook_secret,
            replay_window_seconds: if options.replay_window_seconds == 0 {
                DEFAULT_WINDOW_SECONDS
            } else {
                options.replay_window_seconds
            },
            inbox_id,
            inbox_by_message: Mutex::new(IndexMap::new()),
        })
    }

    pub fn from_environment() -> Result<Self> {
        Self::new(AgentMailOptions {
            api_key: env("AGENTMAIL_API_KEY").map(SecretValue::new),
            webhook_secret: env("AGENTMAIL_WEBHOOK_SECRET").map(SecretValue::new),
            base_url: env("AGENTMAIL_BASE_URL").unwrap_or_else(|| DEFAULT_API.to_owned()),
            inbox_id: env("AGENTMAIL_INBOX_ID"),
            replay_window_seconds: env("AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS")
                .and_then(|value| value.parse().ok())
                .unwrap_or(DEFAULT_WINDOW_SECONDS),
            trusted_download_sockets: Vec::new(),
        })
    }

    fn remember_inbox(&self, message_id: &str, inbox: String) {
        let mut memo = self
            .inbox_by_message
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if memo.len() >= INBOX_MEMO_LIMIT && !memo.contains_key(message_id) {
            memo.shift_remove_index(0);
        }
        memo.insert(message_id.to_owned(), inbox);
    }

    fn reply_inbox(&self, message_id: &str) -> Result<String> {
        if let Some(inbox) = &self.inbox_id {
            return Ok(inbox.clone());
        }
        self.inbox_by_message
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(message_id)
            .cloned()
            .ok_or(InboundError::InvalidReply)
    }
}

#[async_trait]
impl InboundEmailProvider for AgentMailInbound {
    async fn verify_signature(&self, headers: &HeaderMap, body: &[u8]) -> Result<bool> {
        let secret = self
            .webhook_secret
            .as_ref()
            .map(SecretValue::expose)
            .and_then(nonempty)
            .ok_or(InboundError::NotConfigured)?;
        if body.len() > MAX_WEBHOOK_BYTES {
            return Ok(false);
        }
        let Some(id) = exact_header(headers, "svix-id", "webhook-id") else {
            return Ok(false);
        };
        let Some(timestamp) = exact_header(headers, "svix-timestamp", "webhook-timestamp") else {
            return Ok(false);
        };
        if !timestamp.bytes().all(|value| value.is_ascii_digit()) {
            return Ok(false);
        }
        let Ok(seconds) = timestamp.parse::<i64>() else {
            return Ok(false);
        };
        if Utc::now().timestamp().abs_diff(seconds) > self.replay_window_seconds {
            return Ok(false);
        }
        let key = secret.strip_prefix("whsec_").unwrap_or(secret);
        let Some(key) = decode_base64(key).filter(|key| !key.is_empty()) else {
            return Ok(false);
        };
        let mut signer =
            Hmac::<Sha256>::new_from_slice(&key).map_err(|_| InboundError::NotConfigured)?;
        signer.update(id.as_bytes());
        signer.update(b".");
        signer.update(timestamp.as_bytes());
        signer.update(b".");
        signer.update(body);
        let sig_header = if headers.contains_key("svix-signature") {
            "svix-signature"
        } else {
            "webhook-signature"
        };
        let matched = headers
            .get_all(sig_header)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(str::split_ascii_whitespace)
            .filter_map(|value| value.strip_prefix("v1,").and_then(decode_base64))
            .any(|signature| signer.clone().verify_slice(&signature).is_ok());
        Ok(matched)
    }

    async fn parse_webhook(&self, _: &HeaderMap, body: Payload<'_>) -> Result<InboundEmail> {
        let event: Map<String, Value> = match body {
            Payload::Raw(input) if input.len() > MAX_WEBHOOK_BYTES => {
                return Err(InboundError::TooLarge);
            }
            Payload::Raw(input) => {
                serde_json::from_slice(input).map_err(|_| InboundError::InvalidPayload)?
            }
            Payload::Fields(input) => input.clone(),
        };
        let event_type = field(&event, "event_type").ok_or(InboundError::InvalidPayload)?;
        if event_type != "message.received" && !event_type.starts_with("message.received.") {
            return Err(InboundError::InvalidPayload);
        }
        let mut message = event
            .get("message")
            .and_then(Value::as_object)
            .cloned()
            .ok_or(InboundError::InvalidPayload)?;
        let inbox = required_id(&message, "inbox_id")?;
        let message_id = required_id(&message, "message_id")?;
        if self
            .inbox_id
            .as_ref()
            .is_some_and(|configured| configured != &inbox)
        {
            return Err(InboundError::InvalidPayload);
        }
        if field(&message, "text").is_none() && field(&message, "html").is_none() {
            message.extend(self.api.message(&inbox, &message_id).await?);
        }
        let attachments = self
            .api
            .attachments(&inbox, &message_id, message.get("attachments"))
            .await?;
        let normalized = normalize(message_id, &message, attachments);
        self.remember_inbox(&normalized.id, inbox);
        Ok(normalized)
    }

    fn supports_reply(&self) -> bool {
        true
    }

    async fn reply_to(&self, email: &InboundEmail, reply: Reply) -> Result<ReplyResult> {
        let inbox = self.reply_inbox(&email.id)?;
        self.api.reply(&inbox, email, reply).await
    }
}

fn normalize(
    id: String,
    message: &Map<String, Value>,
    attachments: Vec<Attachment>,
) -> InboundEmail {
    let from = strings(
        message
            .get("from")
            .filter(|value| !value.is_null())
            .or_else(|| message.get("from_")),
    )
    .into_iter()
    .next()
    .unwrap_or_default();
    let references = strings(message.get("references"))
        .into_iter()
        .filter_map(|value| unwrap_id(&value))
        .collect::<Vec<_>>();
    let cc = strings(message.get("cc"));
    let timestamp = ["timestamp", "created_at"]
        .into_iter()
        .filter_map(|name| field(message, name))
        .find_map(|value| value.parse::<DateTime<Utc>>().ok());
    InboundEmail {
        message_id: unwrap_id(&id),
        id,
        from,
        to: strings(message.get("to")),
        cc: (!cc.is_empty()).then_some(cc),
        subject: field(message, "subject").unwrap_or_default().to_owned(),
        text_body: field(message, "text").map(str::to_owned),
        html_body: field(message, "html").map(str::to_owned),
        attachments: (!attachments.is_empty()).then_some(attachments),
        headers: normalized_headers(message.get("headers")),
        received_at: timestamp.unwrap_or_else(Utc::now),
        in_reply_to: field(message, "in_reply_to").and_then(unwrap_id),
        references: (!references.is_empty()).then_some(references),
    }
}

fn normalized_headers(value: Option<&Value>) -> BTreeMap<String, Header> {
    let mut fields = BTreeMap::<String, Vec<String>>::new();
    for (name, value) in value.and_then(Value::as_object).into_iter().flatten() {
        let values = text_entries(Some(value)).map(str::to_owned);
        fields
            .entry(name.to_ascii_lowercase())
            .or_default()
            .extend(values);
    }
    fields
        .into_iter()
        .filter_map(|(name, mut values)| {
            let header = match values.len() {
                0 => return None,
                1 => Header::Single(values.remove(0)),
                _ => Header::Multiple(values),
            };
            Some((name, header))
        })
        .collect()
}

fn text_entries(value: Option<&Value>) -> impl Iterator<Item = &str> {
    value
        .into_iter()
        .flat_map(|value| match value {
            Value::Array(values) => values.as_slice(),
            other => std::slice::from_ref(other),
        })
        .filter_map(Value::as_str)
}

fn strings(value: Option<&Value>) -> Vec<String> {
    text_entries(value)
        .filter_map(nonempty)
        .map(str::to_owned)
        .collect()
}

fn exact_header<'a>(headers: &'a HeaderMap, primary: &str, alias: &str) -> Option<&'a str> {
    let raw = if headers.contains_key(primary) {
        headers.get(primary)
    } else {
        headers.get(alias)
    };
    raw?.to_str().ok().filter(|value| !value.is_empty())
}

fn decode_base64(value: &str) -> Option<Vec<u8>> {
    STANDARD
        .decode(value)
        .or_else(|_| STANDARD_NO_PAD.decode(value))
        .ok()
}

fn env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .and_then(|value| nonempty(&value).map(str::to_owned))
}

fn nonempty(value: &str) -> Option<&str> {
    let value = value.trim();
    (!value.is_empty()).then_some(value)
}

fn field<'a>(record: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    record.get(key).and_then(Value::as_str)
}

fn required_id(record: &Map<String, Value>, key: &str) -> Result<String> {
    field(record, key)
        .filter(|value| nonempty(value).is_some())
        .map(str::to_owned)
        .ok_or(InboundError::InvalidPayload)
}

fn unwrap_id(value: &str) -> Option<String> {
    let value = nonempty(value)?;
    let value = value.strip_prefix('<').unwrap_or(value);
    let value = value.strip_suffix('>').unwrap_or(value);
    nonempty(value).map(str::to_owned)
}
