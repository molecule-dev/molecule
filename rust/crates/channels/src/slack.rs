use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use http::{HeaderMap, Method, header};
use molecule_api::{
    channel::{
        Attachment, AttachmentSource, ChannelError, ChannelProvider, Content, Features,
        InboundMessage, OutboundMessage, SendResult,
    },
    secrets::{Definition, Definitions},
};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, json, send};
use percent_encoding::percent_decode_str;
use serde_json::{Map, Value, json};
use sha2::Sha256;
use url::Url;

pub const DEFAULT_ENDPOINT: &str = "https://slack.com/api";
pub const DEFAULT_TOLERANCE_SECONDS: u64 = 300;

/// Slack HTTP and signed webhook configuration.
pub struct SlackOptions {
    pub base_url: String,
    pub signature_tolerance: Duration,
    pub timeout: Duration,
}

impl Default for SlackOptions {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_ENDPOINT.to_owned(),
            signature_tolerance: Duration::from_secs(DEFAULT_TOLERANCE_SECONDS),
            timeout: Duration::from_secs(30),
        }
    }
}

/// Slack Web API outbound messages and verified Events API and slash-command envelopes.
pub struct Slack {
    http: Option<ServiceClient>,
    signing: Option<Hmac<Sha256>>,
    tolerance_seconds: u64,
}

impl Slack {
    pub fn new(
        token: Option<&str>,
        signing_secret: Option<&str>,
        options: SlackOptions,
    ) -> Result<Self, ChannelError> {
        let endpoint = Url::parse(&options.base_url).map_err(|_| ChannelError::Unavailable)?;
        if !secure_endpoint(&endpoint) || endpoint.query().is_some() {
            return Err(ChannelError::Unavailable);
        }
        let http = token
            .filter(|value| !value.is_empty())
            .map(|value| {
                ServiceClient::new(
                    endpoint.as_str(),
                    Some((header::AUTHORIZATION, format!("Bearer {value}"))),
                    options.timeout,
                )
            })
            .transpose()
            .map_err(|_| ChannelError::Unavailable)?;
        let signing = signing_secret
            .filter(|value| !value.is_empty())
            .map(|value| Hmac::new_from_slice(value.as_bytes()))
            .transpose()
            .map_err(|_| ChannelError::Unavailable)?;
        Ok(Self {
            http,
            signing,
            tolerance_seconds: options.signature_tolerance.as_secs(),
        })
    }

    pub fn from_env() -> Result<Self, ChannelError> {
        let token = std::env::var("SLACK_BOT_TOKEN").ok();
        let signing_secret = std::env::var("SLACK_SIGNING_SECRET").ok();
        Self::new(
            token.as_deref(),
            signing_secret.as_deref(),
            SlackOptions::default(),
        )
    }

    pub fn register_secrets(definitions: &Definitions) {
        let mut token = Definition::required(
            "SLACK_BOT_TOKEN",
            "Slack bot token — Create a Slack app, add bot scopes under OAuth & Permissions, install to your workspace, and copy the Bot User OAuth Token.",
        );
        token.help_url = Some("https://api.slack.com/apps".into());
        token.example = Some("xoxb-...".into());
        definitions.register(token);

        let mut secret = Definition::required(
            "SLACK_SIGNING_SECRET",
            "Slack signing secret — Your Slack app → Basic Information → App Credentials → Signing Secret.",
        );
        secret.help_url = Some("https://api.slack.com/apps".into());
        definitions.register(secret);
    }

    /// Validate the installed bot credential using Slack's read-only identity operation.
    pub async fn verify_credentials(&self) -> Result<(), ChannelError> {
        let result = self.post("auth.test", &json!({})).await?;
        if result["user_id"].as_str().is_some_and(|id| !id.is_empty()) {
            Ok(())
        } else {
            Err(ChannelError::Unavailable)
        }
    }

    async fn post(&self, method: &str, body: &Value) -> Result<Value, ChannelError> {
        let http = self.http.as_ref().ok_or(ChannelError::Unavailable)?;
        let request = http
            .request(Method::POST, &[method])
            .map_err(|_| ChannelError::Unavailable)?;
        let response = send(request.json(body))
            .await
            .map_err(|_| ChannelError::Unavailable)?;
        if !response.status().is_success() {
            return Err(ChannelError::Unavailable);
        }
        let body = json::<Value>(response)
            .await
            .map_err(|_| ChannelError::Unavailable)?;
        if body["ok"] != true {
            return Err(ChannelError::Unavailable);
        }
        Ok(body)
    }

    /// Verify the original request bytes while rejecting timestamps outside the allowed window.
    fn verify_at(&self, headers: &HeaderMap, body: &[u8], now_seconds: i64) -> bool {
        let Some(mut signing) = self.signing.clone() else {
            return false;
        };
        let Some(stamp) = signed_header(headers, "x-slack-request-timestamp") else {
            return false;
        };
        if !(1..=20).contains(&stamp.len()) || !stamp.bytes().all(|byte| byte.is_ascii_digit()) {
            return false;
        }
        let Ok(seconds) = stamp.parse::<i64>() else {
            return false;
        };
        if seconds.abs_diff(now_seconds) > self.tolerance_seconds {
            return false;
        }
        let Some(signature) =
            signed_header(headers, "x-slack-signature").and_then(|value| value.strip_prefix("v0="))
        else {
            return false;
        };
        if !signature
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return false;
        }
        let mut digest = [0; 32];
        if hex::decode_to_slice(signature, &mut digest).is_err() {
            return false;
        }
        signing.update(b"v0:");
        signing.update(stamp.as_bytes());
        signing.update(b":");
        signing.update(body);
        signing.verify_slice(&digest).is_ok()
    }
}

#[async_trait]
impl ChannelProvider for Slack {
    fn name(&self) -> &str {
        "slack"
    }

    async fn send(
        &self,
        recipient: &str,
        message: &OutboundMessage,
    ) -> Result<SendResult, ChannelError> {
        if recipient.is_empty() {
            return Err(ChannelError::InvalidMessage);
        }
        let result = self
            .post("chat.postMessage", &outbound(recipient, message))
            .await?;
        let message_id = result["ts"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or(ChannelError::Unavailable)?
            .to_owned();
        let delivered_at = slack_time(&message_id).unwrap_or_else(Utc::now);
        Ok(SendResult {
            message_id,
            delivered_at,
        })
    }

    fn features(&self) -> Features {
        Features {
            text: true,
            buttons: true,
            attachments: true,
            threads: true,
            signed_webhooks: true,
        }
    }

    fn verify_webhook_signature(&self, headers: &HeaderMap, body: &[u8]) -> bool {
        self.verify_at(headers, body, Utc::now().timestamp())
    }

    fn parse_inbound(&self, payload: Value) -> Result<InboundMessage, ChannelError> {
        if let Some(form) = payload.as_str() {
            let fields = form
                .split('&')
                .filter(|segment| !segment.is_empty())
                .map(|segment| {
                    let (key, value) = segment.split_once('=').unwrap_or((segment, ""));
                    Ok((
                        decode_form_part(key)?,
                        Value::String(decode_form_part(value)?),
                    ))
                })
                .collect::<Result<Map<String, Value>, ChannelError>>()?;
            return Ok(slash(&Value::Object(fields), payload));
        }
        if payload["command"].is_string() && payload["user_id"].is_string() {
            return Ok(slash(&payload, payload.clone()));
        }
        let event = &payload["event"];
        if payload["type"] != "event_callback" || !event.is_object() {
            return Err(ChannelError::InvalidPayload);
        }
        Ok(InboundMessage {
            from: event["user"].as_str().unwrap_or("unknown").to_owned(),
            channel: "slack".to_owned(),
            text: event["text"].as_str().map(str::to_owned),
            attachments: Vec::new(),
            thread_id: event["thread_ts"]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(str::to_owned),
            received_at: event["ts"]
                .as_str()
                .and_then(slack_time)
                .unwrap_or_else(Utc::now),
            payload: Some(payload),
        })
    }
}

fn signed_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).into_iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

fn decode_form_part(value: &str) -> Result<String, ChannelError> {
    for (index, byte) in value.bytes().enumerate() {
        if byte == b'%'
            && !value
                .as_bytes()
                .get(index + 1..index + 3)
                .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
        {
            return Err(ChannelError::InvalidPayload);
        }
    }
    percent_decode_str(&value.replace('+', " "))
        .decode_utf8()
        .map(|decoded| decoded.into_owned())
        .map_err(|_| ChannelError::InvalidPayload)
}

fn outbound(recipient: &str, message: &OutboundMessage) -> Value {
    let mut args = json!({"channel":recipient});
    if let Some(text) = message.text() {
        args["text"] = text.into();
    }
    if let Some(thread) = message
        .thread_id
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        args["thread_ts"] = thread.into();
    }
    if let Content::Rich { text, buttons } = &message.content
        && !buttons.is_empty()
    {
        let mut blocks = Vec::new();
        if !text.is_empty() {
            blocks.push(json!({"type":"section","text":{"type":"mrkdwn","text":text}}));
        }
        let actions = buttons
            .iter()
            .enumerate()
            .map(|(index, button)| {
                json!({
                    "type":"button","text":{"type":"plain_text","text":button.label},
                    "value":button.value,"action_id":format!("mol_action_{index}"),
                })
            })
            .collect::<Vec<_>>();
        blocks.push(json!({"type":"actions","elements":actions}));
        args["blocks"] = blocks.into();
    }
    if !message.attachments.is_empty() {
        args["attachments"] = message
            .attachments
            .iter()
            .map(attachment)
            .collect::<Vec<_>>()
            .into();
    }
    args
}

fn attachment(attachment: &Attachment) -> Value {
    let mut result = Map::new();
    if let Some(name) = attachment
        .filename
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        result.insert("title".to_owned(), name.into());
    }
    if let Some(caption) = attachment
        .caption
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        result.insert("text".to_owned(), caption.into());
        result.insert("fallback".to_owned(), caption.into());
    }
    if let Some(AttachmentSource::Url { url }) = &attachment.source {
        let key = if attachment
            .content_type
            .as_deref()
            .is_some_and(|value| value.starts_with("image/"))
        {
            "image_url"
        } else {
            "title_link"
        };
        result.insert(key.to_owned(), url.clone().into());
    }
    Value::Object(result)
}

fn slash(fields: &Value, payload: Value) -> InboundMessage {
    let command = fields["command"].as_str().unwrap_or("/unknown");
    let rest = fields["text"].as_str().unwrap_or_default();
    InboundMessage {
        from: fields["user_id"].as_str().unwrap_or("unknown").to_owned(),
        channel: "slack".to_owned(),
        text: Some(format!("{command} {rest}").trim().to_owned()),
        attachments: Vec::new(),
        thread_id: None,
        payload: Some(payload),
        received_at: Utc::now(),
    }
}

fn slack_time(value: &str) -> Option<DateTime<Utc>> {
    let (seconds, fraction) = value.split_once('.').unwrap_or((value, ""));
    let seconds = seconds.parse::<i64>().ok()?;
    let mut nanos = 0u32;
    for (index, byte) in fraction.bytes().take(9).enumerate() {
        if !byte.is_ascii_digit() {
            return None;
        }
        nanos += u32::from(byte - b'0') * 10u32.pow(8 - index as u32);
    }
    DateTime::from_timestamp(seconds, nanos)
}
