use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use ed25519_dalek::{Signature, VerifyingKey};
use http::{HeaderMap, Method, header};
use molecule_api::channel::{
    Attachment, AttachmentSource, ChannelError, ChannelProvider, Content, Features, InboundMessage,
    OutboundMessage, SendResult,
};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, json, send};
use serde_json::{Value, json};
use url::Url;

const DEFAULT_ENDPOINT: &str = "https://discord.com/api/v10";

pub struct DiscordOptions {
    pub base_url: String,
    pub timeout: Duration,
}

impl Default for DiscordOptions {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_ENDPOINT.to_owned(),
            timeout: Duration::from_secs(10),
        }
    }
}

/// Discord interaction signatures and bot-authenticated REST messages.
pub struct Discord {
    http: Option<ServiceClient>,
    verifying_key: Option<VerifyingKey>,
}

impl Discord {
    pub fn new(
        token: Option<&str>,
        public_key_hex: Option<&str>,
        options: DiscordOptions,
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
                    Some((header::AUTHORIZATION, format!("Bot {value}"))),
                    options.timeout,
                )
            })
            .transpose()
            .map_err(|_| ChannelError::Unavailable)?;
        let verifying_key = public_key_hex
            .filter(|value| !value.is_empty())
            .map(|value| {
                let mut raw = [0; 32];
                hex::decode_to_slice(value, &mut raw).map_err(|_| ChannelError::InvalidPayload)?;
                VerifyingKey::from_bytes(&raw).map_err(|_| ChannelError::InvalidPayload)
            })
            .transpose()?;
        Ok(Self {
            http,
            verifying_key,
        })
    }

    pub fn from_env() -> Result<Self, ChannelError> {
        let token = std::env::var("CHANNEL_DISCORD_BOT_TOKEN").ok();
        let public_key = std::env::var("CHANNEL_DISCORD_PUBLIC_KEY").ok();
        Self::new(
            token.as_deref(),
            public_key.as_deref(),
            DiscordOptions::default(),
        )
    }

    /// Validate the installed bot and its public interaction key via the application read API.
    pub async fn verify_credentials(&self) -> Result<(), ChannelError> {
        let result = self
            .request(Method::GET, &["oauth2", "applications", "@me"], None)
            .await?;
        if !result["id"].as_str().is_some_and(|id| !id.is_empty()) {
            return Err(ChannelError::Unavailable);
        }
        if let Some(key) = self.verifying_key {
            let actual = result["verify_key"]
                .as_str()
                .ok_or(ChannelError::Unavailable)?;
            let mut raw = [0; 32];
            hex::decode_to_slice(actual, &mut raw).map_err(|_| ChannelError::Unavailable)?;
            if raw != key.to_bytes() {
                return Err(ChannelError::Unavailable);
            }
        }
        Ok(())
    }

    async fn request(
        &self,
        method: Method,
        path: &[&str],
        body: Option<Value>,
    ) -> Result<Value, ChannelError> {
        let http = self.http.as_ref().ok_or(ChannelError::Unavailable)?;
        let mut request = http
            .request(method, path)
            .map_err(|_| ChannelError::Unavailable)?;
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = send(request).await.map_err(|_| ChannelError::Unavailable)?;
        if !response.status().is_success() {
            return Err(ChannelError::Unavailable);
        }
        json::<Value>(response)
            .await
            .map_err(|_| ChannelError::Unavailable)
    }
}

#[async_trait]
impl ChannelProvider for Discord {
    fn name(&self) -> &str {
        "discord"
    }

    async fn send(
        &self,
        recipient: &str,
        message: &OutboundMessage,
    ) -> Result<SendResult, ChannelError> {
        if recipient.is_empty() {
            return Err(ChannelError::InvalidMessage);
        }
        let response = self
            .request(
                Method::POST,
                &["channels", recipient, "messages"],
                Some(outbound(message)),
            )
            .await?;
        let message_id = response["id"].as_str().unwrap_or_default().to_owned();
        let delivered_at = response["timestamp"]
            .as_str()
            .and_then(|value| value.parse::<DateTime<Utc>>().ok())
            .unwrap_or_else(Utc::now);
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
        let Some(key) = self.verifying_key else {
            return false;
        };
        let Some(stamp) = headers
            .get("x-signature-timestamp")
            .map(|value| value.as_bytes())
            .filter(|value| !value.is_empty())
        else {
            return false;
        };
        let Some(signature) = headers
            .get("x-signature-ed25519")
            .and_then(|value| value.to_str().ok())
        else {
            return false;
        };
        let mut raw = [0; 64];
        if hex::decode_to_slice(signature, &mut raw).is_err() {
            return false;
        }
        let signed = [stamp, body].concat();
        key.verify_strict(&signed, &Signature::from_bytes(&raw))
            .is_ok()
    }

    fn parse_inbound(&self, payload: Value) -> Result<InboundMessage, ChannelError> {
        if !payload.is_object() {
            return Err(ChannelError::InvalidPayload);
        }
        let user = payload["member"]["user"]["id"]
            .as_str()
            .or_else(|| payload["user"]["id"].as_str())
            .or_else(|| payload["author"]["id"].as_str())
            .unwrap_or_default()
            .to_owned();
        let thread = payload["channel"]["id"]
            .as_str()
            .or_else(|| payload["channel_id"].as_str())
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let text = match payload["type"].as_u64() {
            Some(2) => payload["data"]["name"]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(|name| format!("/{name}")),
            Some(3) => payload["data"]["custom_id"].as_str().map(str::to_owned),
            _ => payload["content"].as_str().map(str::to_owned),
        };
        let attachments = payload["message"]["attachments"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|value| Attachment {
                filename: value["filename"].as_str().map(str::to_owned),
                content_type: value["content_type"].as_str().map(str::to_owned),
                source: value["url"].as_str().map(|url| AttachmentSource::Url {
                    url: url.to_owned(),
                }),
                caption: None,
            })
            .collect();
        Ok(InboundMessage {
            from: user,
            channel: "discord".to_owned(),
            text,
            attachments,
            payload: Some(payload),
            thread_id: thread,
            received_at: Utc::now(),
        })
    }
}

fn outbound(message: &OutboundMessage) -> Value {
    let mut body = json!({});
    if let Some(text) = message.text().filter(|value| !value.is_empty()) {
        body["content"] = text.into();
    }
    if let Content::Rich { buttons, .. } = &message.content
        && !buttons.is_empty()
    {
        let components = buttons
            .iter()
            .map(|button| json!({"type":2,"style":1,"label":button.label,"custom_id":button.value}))
            .collect::<Vec<_>>();
        body["components"] = json!([{"type":1,"components":components}]);
    }
    let embeds = message
        .attachments
        .iter()
        .filter_map(|file| {
            let Some(AttachmentSource::Url { url }) = &file.source else {
                return None;
            };
            let mut embed = json!({"url":url});
            if let Some(caption) = file.caption.as_deref().filter(|value| !value.is_empty()) {
                embed["description"] = caption.into();
            }
            if file
                .content_type
                .as_deref()
                .is_some_and(|value| value.starts_with("image/"))
            {
                embed["image"] = json!({"url":url});
            }
            Some(embed)
        })
        .collect::<Vec<_>>();
    if !embeds.is_empty() {
        body["embeds"] = embeds.into();
    }
    if let Some(thread) = message
        .thread_id
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        body["thread_id"] = thread.into();
    }
    body
}
