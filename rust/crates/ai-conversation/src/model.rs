use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::ai::{Block, Content, Message, Role};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub role: Role,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<AttachmentInfo>>,
    pub timestamp: String,
}

impl ChatMessage {
    pub(crate) fn provider_message(&self) -> Message {
        Message {
            role: self.role,
            content: Content::Text(self.content.clone()),
            reasoning: None,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub input: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentInfo {
    pub filename: String,
    pub media_type: String,
    pub size: u64,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_state: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    pub id: Uuid,
    pub project_id: Uuid,
    pub messages: Vec<ChatMessage>,
    pub ai_context: Context,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Deserialize)]
pub(crate) struct SendMessage {
    pub(crate) message: String,
    pub(crate) model: Option<String>,
    #[serde(default)]
    pub(crate) attachments: Vec<Attachment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[derive(Clone)]
pub(crate) struct Attachment {
    media_type: String,
    data: String,
    filename: Option<String>,
}

impl Attachment {
    pub(crate) fn valid(&self) -> bool {
        let supported = self.media_type.starts_with("image/")
            || self.media_type == "application/pdf"
            || self.media_type.starts_with("audio/")
            || self.media_type.starts_with("video/");
        !supported || (!self.data.is_empty() && STANDARD.decode(&self.data).is_ok())
    }

    pub(crate) fn block(self) -> Block {
        if self.media_type.starts_with("image/") {
            return Block::Image {
                media_type: self.media_type,
                data: self.data,
            };
        }
        if self.media_type == "application/pdf" {
            return Block::Document {
                media_type: self.media_type,
                data: self.data,
                filename: self.filename,
            };
        }
        if self.media_type.starts_with("audio/") {
            return Block::Audio {
                media_type: self.media_type,
                data: self.data,
            };
        }
        if self.media_type.starts_with("video/") {
            return Block::Video {
                media_type: self.media_type,
                data: self.data,
            };
        }
        Block::Text {
            text: format!(
                "[Unsupported attachment: {}]",
                self.filename.unwrap_or(self.media_type)
            ),
        }
    }
}
