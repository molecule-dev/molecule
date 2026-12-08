//! Provider-neutral streaming chat messages, usage, and tool interactions.

use std::{fmt, pin::Pin, sync::Arc};

use futures_util::Stream;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio_util::sync::CancellationToken;

use crate::bond::{Category, DefaultProvider, Registry};
use crate::http::HttpError;

/// Application category for named AI providers.
pub const AI: Category<dyn AiProvider> = Category::new("ai");

/// Resolve one named provider or the application's unambiguous default.
pub fn provider(registry: &Registry, name: Option<&str>) -> Option<Arc<dyn AiProvider>> {
    if let Some(name) = name {
        return registry.get_named(AI, name);
    }
    match registry.default_or_only_named(AI) {
        DefaultProvider::Selected(provider) => Some(provider),
        DefaultProvider::Missing | DefaultProvider::Ambiguous => None,
    }
}

/// Chat message role.
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
    System,
}

/// A conversation turn with text or typed content blocks.
#[derive(Clone, Deserialize, Serialize)]
pub struct Message {
    pub role: Role,
    pub content: Content,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
}

/// Text or a structured conversation turn as accepted by the AI contract.
#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Content {
    Text(String),
    Blocks(Vec<Block>),
}

/// The wire-compatible content variants used across chat providers.
#[derive(Clone, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Block {
    Text {
        text: String,
    },
    Image {
        media_type: String,
        data: String,
    },
    Document {
        media_type: String,
        data: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        filename: Option<String>,
    },
    Audio {
        media_type: String,
        data: String,
    },
    Video {
        media_type: String,
        data: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
    },
    ToolResult {
        #[serde(rename = "tool_use_id")]
        tool_use_id: String,
        content: Value,
    },
}

/// Caller-owned tool definition. Providers emit calls for the caller to handle.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub name: String,
    pub description: String,
    #[serde(rename = "parameters", alias = "inputSchema")]
    pub input_schema: Value,
}

/// Provider-native server tool and its protocol-specific options.
#[derive(Clone, Deserialize, Serialize)]
pub struct ServerTool {
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
    #[serde(flatten)]
    pub options: Map<String, Value>,
}

/// The requested reasoning budget and optional native reasoning level.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Thinking {
    pub budget_tokens: u32,
    pub effort: Option<String>,
}

/// Priority tier chosen or reported by the provider.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Speed {
    Standard,
    Fast,
}

/// Allow the model to choose a tool or require a tool by name.
#[derive(Clone, Debug, Default)]
pub enum ToolChoice {
    #[default]
    Auto,
    Required,
    Named(String),
}

/// Optional lifetime for an ephemeral provider prompt-cache breakpoint.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CacheTtl {
    Default,
    FiveMinutes,
    OneHour,
}

/// Parameters of a single provider chat call.
#[derive(Clone)]
pub struct Chat {
    pub messages: Vec<Message>,
    pub tools: Vec<Tool>,
    pub server_tools: Vec<ServerTool>,
    pub system: Option<String>,
    pub stream: bool,
    pub max_tokens: Option<u32>,
    pub temperature: Option<f64>,
    pub model: Option<String>,
    pub thinking: Option<Thinking>,
    pub speed: Option<Speed>,
    pub request_id: Option<String>,
    pub end_user_id: Option<String>,
    pub tool_choice: ToolChoice,
    pub cache_ttl: Option<CacheTtl>,
    pub stop: Vec<String>,
    pub extra_body: Map<String, Value>,
    pub cancellation: CancellationToken,
}

impl Default for Chat {
    fn default() -> Self {
        Self {
            messages: Vec::new(),
            tools: Vec::new(),
            server_tools: Vec::new(),
            system: None,
            stream: true,
            max_tokens: None,
            temperature: None,
            model: None,
            thinking: None,
            speed: None,
            request_id: None,
            end_user_id: None,
            tool_choice: ToolChoice::Auto,
            cache_ttl: None,
            stop: Vec::new(),
            extra_body: Map::new(),
            cancellation: CancellationToken::new(),
        }
    }
}

/// Usage snapshots and final counts as reported by a provider.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metered_output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_creation_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_search_requests: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<Speed>,
}

/// Correlation details returned by the provider for one response.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
}

/// Streaming output, visible reasoning, incremental usage, and progress signals.
#[derive(Clone, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    Text {
        content: String,
    },
    Thinking {
        content: String,
    },
    ToolUseStart {
        id: String,
        name: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
    },
    ToolInputDelta {
        id: String,
        chars: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
    Usage {
        usage: Usage,
    },
    Done {
        usage: Usage,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider: Option<ResponseMeta>,
    },
    Error {
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        error_key: Option<String>,
    },
    KeepAlive,
}

/// A stream of events for one chat request.
pub type ChatStream<'a> = Pin<Box<dyn Stream<Item = Result<Event, ChatError>> + Send + 'a>>;

/// Errors that prevent the provider from producing a chat event.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ChatError {
    Cancelled,
    Transport(HttpError),
}

impl From<HttpError> for ChatError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

impl fmt::Display for ChatError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Cancelled => formatter.write_str("chat request cancelled"),
            Self::Transport(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for ChatError {}

/// Swappable AI chat provider. A successful stream ends with final token usage.
pub trait AiProvider: Send + Sync {
    fn name(&self) -> &str;
    fn chat(&self, params: Chat) -> ChatStream<'_>;
}
