use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::HeaderMap;
use molecule_api::{
    channel::{
        Attachment, AttachmentSource, ChannelError, ChannelProvider, Content, Features,
        InboundMessage, OutboundMessage, SendResult,
    },
    secrets::{Definition, Definitions},
};
use serde_json::{Value, json};

use crate::graph::{
    Graph, GraphOptions, features, media_url, mime_class, receipt, safe_media_url, valid_id,
};

#[derive(Clone, Debug, Default)]
pub enum MessagingType {
    #[default]
    Response,
    Update,
    MessageTag(String),
}

pub struct Messenger {
    graph: Graph,
    default_type: MessagingType,
}

impl Messenger {
    pub fn new(
        page_token: Option<&str>,
        app_secret: Option<&str>,
        default_type: MessagingType,
        options: GraphOptions,
    ) -> Result<Self, ChannelError> {
        if matches!(&default_type, MessagingType::MessageTag(tag) if !valid_id(tag)) {
            return Err(ChannelError::InvalidMessage);
        }
        Ok(Self {
            graph: Graph::new(page_token, app_secret, options)?,
            default_type,
        })
    }

    pub fn from_env() -> Result<Self, ChannelError> {
        Self::new(
            std::env::var("CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN")
                .ok()
                .as_deref(),
            std::env::var("CHANNEL_MESSENGER_APP_SECRET")
                .ok()
                .as_deref(),
            MessagingType::default(),
            GraphOptions::default(),
        )
    }

    pub fn register_secrets(definitions: &Definitions) {
        let mut token = Definition::required(
            "CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN",
            "Messenger page access token — Create a Meta app with the Messenger product and generate a Page access token for your page.",
        );
        token.help_url = Some("https://developers.facebook.com/apps".into());
        definitions.register(token);

        let mut secret = Definition::required(
            "CHANNEL_MESSENGER_APP_SECRET",
            "Meta app secret — Your Meta app → App settings → Basic → App secret.",
        );
        secret.help_url = Some("https://developers.facebook.com/apps".into());
        definitions.register(secret);
    }
}

#[async_trait]
impl ChannelProvider for Messenger {
    fn name(&self) -> &str {
        "messenger"
    }

    async fn send(
        &self,
        recipient: &str,
        message: &OutboundMessage,
    ) -> Result<SendResult, ChannelError> {
        if !valid_id(recipient) {
            return Err(ChannelError::InvalidMessage);
        }
        let (kind, tag) = match &self.default_type {
            MessagingType::Response => ("RESPONSE", None),
            MessagingType::Update => ("UPDATE", None),
            MessagingType::MessageTag(tag) => ("MESSAGE_TAG", Some(tag)),
        };
        let mut body = json!({
            "recipient":{"id":recipient},
            "messaging_type":kind,
            "message":outbound(message)?,
        });
        if let Some(tag) = tag {
            body["tag"] = json!(tag);
        }
        let result = self.graph.post("me", body).await?;
        if result
            .get("error")
            .is_some_and(|error| !error.is_null() && *error != Value::Bool(false))
        {
            return Err(ChannelError::Unavailable);
        }
        receipt(&result["message_id"])
    }

    fn features(&self) -> Features {
        features()
    }

    fn verify_webhook_signature(&self, headers: &HeaderMap, body: &[u8]) -> bool {
        self.graph.verify(headers, body)
    }

    fn parse_inbound(&self, payload: Value) -> Result<InboundMessage, ChannelError> {
        let event = &payload["entry"][0]["messaging"][0];
        if !event.is_object() {
            return Err(ChannelError::InvalidPayload);
        }
        let from = event["sender"]["id"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let received_at = event["timestamp"]
            .as_i64()
            .and_then(DateTime::from_timestamp_millis)
            .unwrap_or_else(Utc::now);
        let message = &event["message"];
        let (text, attachments) = if message.is_object() {
            (
                message["quick_reply"]["payload"]
                    .as_str()
                    .or_else(|| message["text"].as_str())
                    .map(str::to_owned),
                message["attachments"]
                    .as_array()
                    .map_or_else(Vec::new, |items| {
                        items
                            .iter()
                            .filter(|item| item.is_object())
                            .map(inbound_attachment)
                            .collect()
                    }),
            )
        } else if event["postback"].is_object() {
            (
                event["postback"]["payload"]
                    .as_str()
                    .or_else(|| event["postback"]["title"].as_str())
                    .map(str::to_owned),
                Vec::new(),
            )
        } else if event["delivery"].is_object() || event["read"].is_object() {
            (None, Vec::new())
        } else {
            return Err(ChannelError::InvalidPayload);
        };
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

fn outbound(message: &OutboundMessage) -> Result<Value, ChannelError> {
    match &message.content {
        Content::Media { .. } if !message.attachments.is_empty() => {
            let attachment = &message.attachments[0];
            let kind = match mime_class(attachment) {
                Some("webp") => "image",
                Some(kind) => kind,
                None => "file",
            };
            Ok(json!({"attachment":{
                "type":kind,
                "payload":{"url":media_url(attachment)?,"is_reusable":false},
            }}))
        }
        Content::Rich { text, buttons } if (1..=3).contains(&buttons.len()) => {
            let buttons: Vec<_> = buttons
                .iter()
                .map(
                    |button| json!({"type":"postback","title":button.label,"payload":button.value}),
                )
                .collect();
            Ok(json!({"attachment":{
                "type":"template",
                "payload":{"template_type":"button","text":text,"buttons":buttons},
            }}))
        }
        Content::Rich { text, buttons } if !buttons.is_empty() => {
            let buttons: Vec<_> = buttons.iter().take(13).map(|button| {
                json!({"content_type":"text","title":button.label,"payload":button.value})
            }).collect();
            Ok(json!({"text":text,"quick_replies":buttons}))
        }
        _ => Ok(
            json!({"text":message.text().filter(|value| !value.is_empty()).ok_or(ChannelError::InvalidMessage)?}),
        ),
    }
}

fn inbound_attachment(item: &Value) -> Attachment {
    let content_type = match item["type"].as_str() {
        Some("image") => Some("image/*"),
        Some("video") => Some("video/*"),
        Some("audio") => Some("audio/*"),
        Some("file") => Some("application/octet-stream"),
        _ => None,
    }
    .map(str::to_owned);
    let source = item["payload"]["url"]
        .as_str()
        .filter(|url| safe_media_url(url))
        .map(|url| AttachmentSource::Url {
            url: url.to_owned(),
        });
    Attachment {
        filename: None,
        content_type,
        source,
        caption: None,
    }
}
