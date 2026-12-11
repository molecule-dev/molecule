use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::{HeaderMap, Method};
use molecule_api::channel::{
    Attachment, AttachmentSource, ChannelError, ChannelProvider, Content, Features, InboundMessage,
    OutboundMessage, SendResult,
};
use molecule_api::middleware::validation::coerce_numeric_text;
use molecule_api::secrets::{Definition, Definitions};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, json, send};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use url::Url;

const DEFAULT_ENDPOINT: &str = "https://api.telegram.org";

/// Supported Bot API formatting modes.
#[derive(Clone, Copy, Default)]
pub enum TelegramParseMode {
    #[default]
    Html,
    Markdown,
    MarkdownV2,
}

impl TelegramParseMode {
    fn wire(self) -> &'static str {
        match self {
            Self::Html => "HTML",
            Self::Markdown => "Markdown",
            Self::MarkdownV2 => "MarkdownV2",
        }
    }
}

pub struct TelegramOptions {
    pub base_url: String,
    pub parse_mode: TelegramParseMode,
    pub timeout: Duration,
}

impl Default for TelegramOptions {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_ENDPOINT.to_owned(),
            parse_mode: TelegramParseMode::default(),
            timeout: Duration::from_secs(10),
        }
    }
}

/// Bot API messaging and webhook verification using Telegram's shared-secret header.
pub struct Telegram {
    http: ServiceClient,
    bot_path: Option<String>,
    webhook_secret: Option<Vec<u8>>,
    parse_mode: TelegramParseMode,
}

impl Telegram {
    pub fn register_secrets(definitions: &Definitions) {
        definitions.register_many([
            Definition {
                help_url: Some("https://t.me/BotFather".to_owned()),
                example: Some("123456789:ABC-DEF...".to_owned()),
                ..Definition::required(
                    "CHANNEL_TELEGRAM_BOT_TOKEN",
                    "Telegram bot token — Create a bot with @BotFather in Telegram (/newbot) and copy the token.",
                )
            },
            Definition {
                required: false,
                ..Definition::required(
                    "CHANNEL_TELEGRAM_WEBHOOK_SECRET",
                    "Telegram webhook secret — Secret token passed to setWebhook so Telegram signs updates. Auto-generated at scaffold — no manual setup needed.",
                )
            },
        ]);
    }

    pub fn new(
        token: Option<&str>,
        webhook_secret: Option<&str>,
        options: TelegramOptions,
    ) -> Result<Self, ChannelError> {
        let endpoint = Url::parse(&options.base_url).map_err(|_| ChannelError::Unavailable)?;
        if !secure_endpoint(&endpoint) {
            return Err(ChannelError::Unavailable);
        }
        let bot_path = token
            .filter(|value| !value.is_empty())
            .map(|value| format!("bot{value}"));
        let webhook_secret = webhook_secret
            .filter(|value| !value.is_empty())
            .map(|value| value.as_bytes().to_vec());
        let http = ServiceClient::new(endpoint.as_str(), None, options.timeout)
            .map_err(|_| ChannelError::Unavailable)?;
        Ok(Self {
            http,
            bot_path,
            webhook_secret,
            parse_mode: options.parse_mode,
        })
    }

    pub fn from_env() -> Result<Self, ChannelError> {
        let token = std::env::var("CHANNEL_TELEGRAM_BOT_TOKEN").ok();
        let webhook_secret = std::env::var("CHANNEL_TELEGRAM_WEBHOOK_SECRET").ok();
        Self::new(
            token.as_deref(),
            webhook_secret.as_deref(),
            TelegramOptions::default(),
        )
    }

    /// Validate the installed bot credential using Telegram's read-only identity operation.
    pub async fn verify_credentials(&self) -> Result<(), ChannelError> {
        let result = self.post("getMe", &json!({})).await?;
        if result["is_bot"] == true && scalar_id(&result["id"]).is_some() {
            Ok(())
        } else {
            Err(ChannelError::Unavailable)
        }
    }

    async fn post(&self, method: &str, body: &Value) -> Result<Value, ChannelError> {
        let path = self.bot_path.as_deref().ok_or(ChannelError::Unavailable)?;
        // Telegram embeds the bot credential in the path. Only return redacted error variants.
        let request = self
            .http
            .request(Method::POST, &[path, method])
            .map_err(|_| ChannelError::Unavailable)?;
        let response = send(request.json(body))
            .await
            .map_err(|_| ChannelError::Unavailable)?;
        if !response.status().is_success() {
            return Err(ChannelError::Unavailable);
        }
        let mut envelope = json::<Value>(response)
            .await
            .map_err(|_| ChannelError::Unavailable)?;
        if envelope["ok"] != true {
            return Err(ChannelError::Unavailable);
        }
        envelope
            .as_object_mut()
            .and_then(|object| object.remove("result"))
            .ok_or(ChannelError::Unavailable)
    }
}

#[async_trait]
impl ChannelProvider for Telegram {
    fn name(&self) -> &str {
        "telegram"
    }

    async fn send(
        &self,
        recipient: &str,
        message: &OutboundMessage,
    ) -> Result<SendResult, ChannelError> {
        if recipient.is_empty() {
            return Err(ChannelError::InvalidMessage);
        }
        let (method, body) = outbound(recipient, message, self.parse_mode)?;
        let result = self.post(method, &body).await?;
        let message_id = scalar_id(&result["message_id"]).ok_or(ChannelError::Unavailable)?;
        Ok(SendResult {
            message_id,
            delivered_at: telegram_time(&result["date"]),
        })
    }

    fn features(&self) -> Features {
        Features {
            text: true,
            buttons: true,
            attachments: true,
            threads: true,
            signed_webhooks: false,
        }
    }

    fn verify_webhook_signature(&self, headers: &HeaderMap, _body: &[u8]) -> bool {
        let value = headers
            .get("x-telegram-bot-api-secret-token")
            .map(|header| header.as_bytes());
        value
            .zip(self.webhook_secret.as_deref())
            .is_some_and(|(received, expected)| received.ct_eq(expected).into())
    }

    fn parse_inbound(&self, payload: Value) -> Result<InboundMessage, ChannelError> {
        if let Some(message) = [
            "message",
            "edited_message",
            "channel_post",
            "edited_channel_post",
        ]
        .into_iter()
        .map(|key| &payload[key])
        .find(|value| !value.is_null())
        .filter(|value| value.is_object())
        {
            let sender = message
                .get("from")
                .filter(|value| !value.is_null())
                .unwrap_or(&message["chat"]);
            let caption = message["caption"].as_str();
            return Ok(InboundMessage {
                from: sender_id(sender)?,
                channel: "telegram".to_owned(),
                text: message["text"].as_str().or(caption).map(str::to_owned),
                attachments: attachments(message, caption),
                thread_id: scalar_id(&message["message_thread_id"]),
                received_at: telegram_time(&message["date"]),
                payload: Some(payload),
            });
        }
        let callback = &payload["callback_query"];
        if callback.is_object() {
            return Ok(InboundMessage {
                from: sender_id(&callback["from"])?,
                channel: "telegram".to_owned(),
                text: callback["data"].as_str().map(str::to_owned),
                attachments: Vec::new(),
                thread_id: scalar_id(&callback["message"]["message_thread_id"]),
                received_at: Utc::now(),
                payload: Some(payload),
            });
        }
        let inline = &payload["inline_query"];
        if let Some(query) = inline["query"].as_str() {
            return Ok(InboundMessage {
                from: sender_id(&inline["from"])?,
                channel: "telegram".to_owned(),
                text: Some(query.to_owned()),
                attachments: Vec::new(),
                thread_id: None,
                received_at: Utc::now(),
                payload: Some(payload),
            });
        }
        Err(ChannelError::InvalidPayload)
    }
}

fn outbound(
    recipient: &str,
    message: &OutboundMessage,
    parse_mode: TelegramParseMode,
) -> Result<(&'static str, Value), ChannelError> {
    let mut body = json!({"chat_id":recipient});
    if let Some(thread) = message
        .thread_id
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        let value = coerce_numeric_text(thread);
        body["message_thread_id"] =
            if value.fract() == 0.0 && (i64::MIN as f64..i64::MAX as f64).contains(&value) {
                Value::from(value as i64)
            } else {
                serde_json::Number::from_f64(value).map_or_else(|| Value::from(thread), Value::from)
            };
    }
    let text = message.text();
    if text.is_some_and(|value| !value.is_empty()) {
        body["parse_mode"] = parse_mode.wire().into();
    }
    let method = if matches!(message.content, Content::Media { .. })
        && let Some(file) = message.attachments.first()
    {
        let Some(AttachmentSource::Url { url }) = &file.source else {
            return Err(ChannelError::Unsupported);
        };
        let image = file
            .content_type
            .as_deref()
            .is_some_and(|mime| mime.starts_with("image/"))
            || file
                .filename
                .as_deref()
                .and_then(|name| name.rsplit_once('.'))
                .is_some_and(|(_, suffix)| {
                    matches!(
                        suffix.to_ascii_lowercase().as_str(),
                        "png" | "jpg" | "jpeg" | "gif" | "webp"
                    )
                });
        let (method, field) = if image {
            ("sendPhoto", "photo")
        } else {
            ("sendDocument", "document")
        };
        body[field] = url.as_str().into();
        if let Some(caption) = text.or(file.caption.as_deref()) {
            body["caption"] = caption.into();
        }
        method
    } else {
        if let Some(text) = text {
            body["text"] = text.into();
        }
        "sendMessage"
    };
    if let Content::Rich { buttons, .. } = &message.content
        && !buttons.is_empty()
    {
        let keys = buttons
            .iter()
            .map(|button| json!({"text":button.label,"callback_data":button.value}))
            .collect::<Vec<_>>();
        body["reply_markup"] = json!({"inline_keyboard":[keys]});
    }
    Ok((method, body))
}

fn sender_id(value: &Value) -> Result<String, ChannelError> {
    scalar_id(&value["id"]).ok_or(ChannelError::InvalidPayload)
}

fn scalar_id(value: &Value) -> Option<String> {
    value
        .as_f64()
        .filter(|id| id.fract() == 0.0 && id.abs() <= 9_007_199_254_740_991.0)
        .map(|id| (id as i64).to_string())
}

fn telegram_time(value: &Value) -> DateTime<Utc> {
    value
        .as_f64()
        .filter(|seconds| *seconds != 0.0 && seconds.abs() <= 8.64e12)
        .and_then(|seconds| DateTime::from_timestamp_millis((seconds * 1_000.0) as i64))
        .unwrap_or_else(Utc::now)
}

fn attachments(message: &Value, caption: Option<&str>) -> Vec<Attachment> {
    let caption = caption.filter(|value| !value.is_empty()).map(str::to_owned);
    let mut attachments = Vec::new();
    if let Some(photo) = message["photo"].as_array().and_then(|files| files.last())
        && let Some(file) = photo["file_id"].as_str()
    {
        attachments.push(Attachment {
            filename: Some(photo["file_unique_id"].as_str().unwrap_or(file).to_owned()),
            content_type: Some("image/jpeg".to_owned()),
            source: None,
            caption: caption.clone(),
        });
    }
    let document = &message["document"];
    if document.is_object() {
        attachments.push(Attachment {
            filename: document["file_name"]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(str::to_owned),
            content_type: document["mime_type"]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(str::to_owned),
            source: None,
            caption,
        });
    }
    attachments
}
