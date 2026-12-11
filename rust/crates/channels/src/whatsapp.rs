use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::HeaderMap;
use molecule_api::{
    channel::{
        Attachment, ChannelError, ChannelProvider, Content, Features, InboundMessage,
        OutboundMessage, SendResult,
    },
    secrets::{Definition, Definitions},
};
use serde_json::{Value, json};

use crate::graph::{Graph, GraphOptions, features, media_url, mime_class, receipt, valid_id};

pub struct WhatsApp {
    graph: Graph,
    sender: Option<String>,
}

/// A pre-approved WhatsApp template and its ordered body substitutions.
pub struct Template<'a> {
    pub name: &'a str,
    pub language: &'a str,
    pub body_parameters: &'a [String],
}

impl WhatsApp {
    pub fn new(
        token: Option<&str>,
        sender: Option<&str>,
        app_secret: Option<&str>,
        options: GraphOptions,
    ) -> Result<Self, ChannelError> {
        let sender = sender.filter(|value| !value.is_empty()).map(str::to_owned);
        if sender
            .as_deref()
            .is_some_and(|sender| !sender.bytes().all(|byte| byte.is_ascii_digit()))
        {
            return Err(ChannelError::Unavailable);
        }
        Ok(Self {
            graph: Graph::new(token, app_secret, options)?,
            sender,
        })
    }

    pub fn from_env() -> Result<Self, ChannelError> {
        Self::new(
            std::env::var("CHANNEL_WHATSAPP_ACCESS_TOKEN")
                .ok()
                .as_deref(),
            std::env::var("CHANNEL_WHATSAPP_PHONE_NUMBER_ID")
                .ok()
                .as_deref(),
            std::env::var("CHANNEL_WHATSAPP_APP_SECRET").ok().as_deref(),
            GraphOptions::default(),
        )
    }

    pub fn register_secrets(definitions: &Definitions) {
        let mut token = Definition::required(
            "CHANNEL_WHATSAPP_ACCESS_TOKEN",
            "WhatsApp access token — Create a Meta app with the WhatsApp product and generate a permanent access token (System User).",
        );
        token.help_url = Some("https://developers.facebook.com/apps".into());
        definitions.register(token);

        let mut phone_id = Definition::required(
            "CHANNEL_WHATSAPP_PHONE_NUMBER_ID",
            "WhatsApp phone number ID — WhatsApp → API Setup → Phone number ID (not the phone number itself).",
        );
        phone_id.help_url = Some("https://developers.facebook.com/apps".into());
        definitions.register(phone_id);

        let mut secret = Definition::required(
            "CHANNEL_WHATSAPP_APP_SECRET",
            "Meta app secret (WhatsApp) — Your Meta app → App settings → Basic → App secret (verifies webhook signatures).",
        );
        secret.help_url = Some("https://developers.facebook.com/apps".into());
        definitions.register(secret);
    }

    pub async fn send_template(
        &self,
        recipient: &str,
        template: Template<'_>,
    ) -> Result<SendResult, ChannelError> {
        if !valid_id(template.name) || !valid_id(template.language) {
            return Err(ChannelError::InvalidMessage);
        }
        let mut body = json!({
            "name": template.name,
            "language": {"code":template.language},
        });
        if !template.body_parameters.is_empty() {
            let parameters: Vec<_> = template
                .body_parameters
                .iter()
                .map(|value| json!({"type":"text","text":value}))
                .collect();
            body["components"] = json!([{"type":"body","parameters":parameters}]);
        }
        self.send_body(recipient, "template", body).await
    }

    async fn send_body(
        &self,
        recipient: &str,
        kind: &str,
        part: Value,
    ) -> Result<SendResult, ChannelError> {
        if !valid_id(recipient) {
            return Err(ChannelError::InvalidMessage);
        }
        let sender = self.sender.as_deref().ok_or(ChannelError::Unavailable)?;
        let mut body = json!({
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": recipient,
            "type": kind,
        });
        body[kind] = part;
        let result = self.graph.post(sender, body).await?;
        receipt(&result["messages"][0]["id"])
    }
}

#[async_trait]
impl ChannelProvider for WhatsApp {
    fn name(&self) -> &str {
        "whatsapp"
    }

    async fn send(
        &self,
        recipient: &str,
        message: &OutboundMessage,
    ) -> Result<SendResult, ChannelError> {
        let (kind, body) = match &message.content {
            Content::Rich { text, buttons } if !buttons.is_empty() => {
                let buttons: Vec<_> = buttons
                    .iter()
                    .take(3)
                    .map(|button| {
                        json!({"type":"reply","reply":{"id":button.value,"title":button.label}})
                    })
                    .collect();
                let mut interactive = json!({
                    "type": "button",
                    "action": {"buttons": buttons},
                });
                if !text.is_empty() {
                    interactive["body"] = json!({"text": text});
                }
                ("interactive", interactive)
            }
            Content::Media { text }
                if !message.attachments.is_empty() && message.attachments[0].source.is_some() =>
            {
                let first = &message.attachments[0];
                let kind = match mime_class(first) {
                    Some("webp") => "sticker",
                    Some(kind) => kind,
                    None => "document",
                };
                let mut body = json!({"link":media_url(first)?});
                if !matches!(kind, "audio" | "sticker")
                    && let Some(caption) = first.caption.as_ref().or(text.as_ref())
                {
                    body["caption"] = json!(caption);
                }
                if kind == "document"
                    && let Some(filename) = &first.filename
                {
                    body["filename"] = json!(filename);
                }
                (kind, body)
            }
            _ => (
                "text",
                json!({"body":message.text().filter(|value| !value.is_empty()).ok_or(ChannelError::InvalidMessage)?}),
            ),
        };
        self.send_body(recipient, kind, body).await
    }

    fn features(&self) -> Features {
        features()
    }

    fn verify_webhook_signature(&self, headers: &HeaderMap, body: &[u8]) -> bool {
        self.graph.verify(headers, body)
    }

    fn parse_inbound(&self, payload: Value) -> Result<InboundMessage, ChannelError> {
        let value = &payload["entry"][0]["changes"][0]["value"];
        if !value.is_object() {
            return Err(ChannelError::InvalidPayload);
        }
        let inbound = &value["messages"][0];
        let received_at = inbound["timestamp"]
            .as_str()
            .and_then(|value| value.parse().ok())
            .and_then(|seconds| DateTime::from_timestamp(seconds, 0))
            .unwrap_or_else(Utc::now);
        let from = inbound["from"]
            .as_str()
            .or_else(|| value["metadata"]["display_phone_number"].as_str())
            .unwrap_or_default()
            .to_owned();
        let (text, attachments) = inbound_content(inbound);
        Ok(InboundMessage {
            from,
            channel: self.name().to_owned(),
            text,
            attachments,
            payload: Some(payload),
            thread_id: None,
            received_at,
        })
    }
}

fn inbound_content(message: &Value) -> (Option<String>, Vec<Attachment>) {
    let mut attachments = Vec::new();
    let text = match message["type"].as_str() {
        Some("text") => message["text"]["body"].as_str().map(str::to_owned),
        Some("button") => message["button"]["payload"]
            .as_str()
            .or_else(|| message["button"]["text"].as_str())
            .map(str::to_owned),
        Some("interactive") => {
            let replies = &message["interactive"];
            replies["button_reply"]["id"]
                .as_str()
                .or_else(|| replies["list_reply"]["id"].as_str())
                .or_else(|| replies["button_reply"]["title"].as_str())
                .or_else(|| replies["list_reply"]["title"].as_str())
                .map(str::to_owned)
        }
        Some("location") => {
            let location = &message["location"];
            location.as_object().and_then(|_| {
                let (latitude, longitude) = (
                    location["latitude"].as_f64()?,
                    location["longitude"].as_f64()?,
                );
                let mut text = format!("{latitude},{longitude}");
                for detail in [location["name"].as_str(), location["address"].as_str()]
                    .into_iter()
                    .flatten()
                {
                    if !detail.is_empty() {
                        text.push(' ');
                        text.push_str(detail);
                    }
                }
                Some(text)
            })
        }
        Some(kind @ ("audio" | "image" | "video" | "document" | "sticker"))
            if message[kind].is_object() =>
        {
            let media = &message[kind];
            let caption = media["caption"].as_str().map(str::to_owned);
            attachments.push(Attachment {
                filename: media["filename"].as_str().map(str::to_owned),
                content_type: media["mime_type"].as_str().map(str::to_owned),
                source: None,
                caption: caption.clone(),
            });
            caption
        }
        _ => None,
    };
    (text, attachments)
}
