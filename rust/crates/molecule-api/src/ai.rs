//! Provider-neutral streaming chat messages, usage, and tool interactions.

use std::{fmt, pin::Pin, sync::Arc};

use futures_util::Stream;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize, ser::SerializeStruct};
use serde_json::{Map, Value};
use tokio_util::sync::CancellationToken;

use crate::bond::{AlreadyBonded, Category, DefaultProvider, Registry};
use crate::http::HttpError;
use crate::i18n::{TranslateOptions, translate};
use crate::secrets::SecretValue;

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

/// Access to the default and named AI providers in one application.
pub struct AiClient<'a>(&'a Registry);

impl<'a> AiClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(AI);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn AiProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(AI, provider).map(|_| ())
    }

    pub fn set_named_provider(
        &self,
        name: &str,
        provider: Arc<dyn AiProvider>,
    ) -> Result<(), AlreadyBonded> {
        self.0
            .register_named_and_promote(AI, name, provider)
            .map(|_| ())
    }

    pub fn provider(&self) -> Option<Arc<dyn AiProvider>> {
        provider(self.0, None)
    }

    pub fn provider_by_name(&self, name: &str) -> Option<Arc<dyn AiProvider>> {
        provider(self.0, Some(name))
    }

    /// Named providers in registration order.
    pub fn named_providers(&self) -> IndexMap<String, Arc<dyn AiProvider>> {
        self.0.named_in_order(AI).into_iter().collect()
    }

    pub fn has_provider(&self, name: Option<&str>) -> bool {
        provider(self.0, name.filter(|name| !name.is_empty())).is_some()
    }

    pub fn require_provider(&self) -> Result<Arc<dyn AiProvider>, ProviderError> {
        require_provider(self.0)
    }
}

/// Resolve the required default without changing the application's startup requirements.
pub fn require_provider(registry: &Registry) -> Result<Arc<dyn AiProvider>, ProviderError> {
    let message = |key, default_value| {
        translate(
            registry,
            key,
            None,
            TranslateOptions {
                default_value: Some(default_value),
                ..TranslateOptions::default()
            },
        )
    };
    match registry.default_or_only_named(AI) {
        DefaultProvider::Selected(provider) => Ok(provider),
        DefaultProvider::Missing => Err(ProviderError::Missing(message(
            "ai.error.noProvider",
            "AI provider not configured. Bond an AI provider first.",
        ))),
        DefaultProvider::Ambiguous => Err(ProviderError::Ambiguous(message(
            "ai.error.ambiguousProvider",
            "Multiple named AI providers are bonded and no default was set. Use getProviderByName(name) to select one.",
        ))),
    }
}

/// A required default could not be resolved. The message uses the app's translator.
#[derive(Debug, Eq, PartialEq)]
pub enum ProviderError {
    Missing(String),
    Ambiguous(String),
}

impl fmt::Display for ProviderError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing(message) | Self::Ambiguous(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for ProviderError {}

/// Catalog model and media type of one encoded image.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageInputSize<'a> {
    pub model: &'a str,
    pub media_type: &'a str,
}

/// A documented upper bound on image input tokens, if the provider can price it.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ImageInputTokenEstimate(Option<f64>);

impl ImageInputTokenEstimate {
    pub const UNKNOWN: Self = Self(None);

    /// Non-finite and negative values do not represent a usable ceiling.
    pub fn upper_bound(tokens: f64) -> Self {
        Self(
            (tokens.is_finite() && tokens >= 0.0).then_some(if tokens == 0.0 {
                0.0
            } else {
                tokens
            }),
        )
    }

    pub fn is_known(self) -> bool {
        self.0.is_some()
    }

    pub fn upper_bound_tokens(self) -> Option<f64> {
        self.0
    }
}

impl<'de> Deserialize<'de> for ImageInputTokenEstimate {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire {
            known: bool,
            #[serde(default)]
            upper_bound_tokens: Option<f64>,
        }
        let wire = Wire::deserialize(deserializer)?;
        if !wire.known {
            return Ok(Self::UNKNOWN);
        }
        let Some(tokens) = wire.upper_bound_tokens else {
            return Err(serde::de::Error::missing_field("upperBoundTokens"));
        };
        let estimate = Self::upper_bound(tokens);
        if estimate.is_known() {
            Ok(estimate)
        } else {
            Err(serde::de::Error::custom(
                "upperBoundTokens must be finite and non-negative",
            ))
        }
    }
}

impl Serialize for ImageInputTokenEstimate {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let known = self.0.is_some();
        let mut estimate =
            serializer.serialize_struct("ImageInputTokenEstimate", 1 + usize::from(known))?;
        estimate.serialize_field("known", &known)?;
        if let Some(tokens) = self.0 {
            estimate.serialize_field("upperBoundTokens", &tokens)?;
        }
        estimate.end()
    }
}

/// Ask the selected provider for its documented image input ceiling.
pub fn estimate_image_input_tokens(
    provider: Option<&dyn AiProvider>,
    image: ImageInputSize<'_>,
) -> ImageInputTokenEstimate {
    provider.map_or(ImageInputTokenEstimate::UNKNOWN, |provider| {
        provider.estimate_image_input_tokens(image)
    })
}

/// Chat message role.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
    System,
}

/// A conversation turn with text or typed content blocks.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Message {
    pub role: Role,
    pub content: Content,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
}

/// Text or a structured conversation turn as accepted by the AI contract.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Content {
    Text(String),
    Blocks(Vec<Block>),
}

/// The wire-compatible content variants used across chat providers.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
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

/// JSON Schema definition for tool input parameters.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct JsonSchema {
    #[serde(rename = "type")]
    pub schema_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub properties: Option<IndexMap<String, JsonSchema>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items: Option<Box<JsonSchema>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(rename = "enum", default, skip_serializing_if = "Option::is_none")]
    pub enum_values: Option<Vec<Value>>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Configuration defaults for an AI provider.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
}

/// Caller-owned tool definition. Providers emit calls for the caller to handle.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub name: String,
    pub description: String,
    #[serde(rename = "parameters", alias = "inputSchema")]
    pub input_schema: Value,
}

/// Provider-native server tool and its protocol-specific options.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ServerTool {
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
    #[serde(flatten)]
    pub options: Map<String, Value>,
}

/// The requested reasoning budget and optional native reasoning level.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Thinking {
    pub budget_tokens: u32,
    pub effort: Option<String>,
}

impl Serialize for Thinking {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let len = 2 + usize::from(self.effort.is_some());
        let mut state = serializer.serialize_struct("Thinking", len)?;
        state.serialize_field("type", "enabled")?;
        state.serialize_field("budgetTokens", &self.budget_tokens)?;
        if let Some(effort) = &self.effort {
            state.serialize_field("effort", effort)?;
        }
        state.end()
    }
}

impl<'de> Deserialize<'de> for Thinking {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire {
            #[serde(rename = "type", default)]
            kind: Option<String>,
            budget_tokens: u32,
            #[serde(default)]
            effort: Option<String>,
        }
        let wire = Wire::deserialize(deserializer)?;
        if let Some(kind) = wire.kind.as_deref()
            && kind != "enabled"
        {
            return Err(serde::de::Error::custom(format!(
                "unsupported thinking type: {kind}"
            )));
        }
        Ok(Self {
            budget_tokens: wire.budget_tokens,
            effort: wire.effort,
        })
    }
}

/// Priority tier chosen or reported by the provider.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Speed {
    Standard,
    Fast,
}

/// Allow the model to choose a tool or require a tool by name.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum ToolChoice {
    #[default]
    Auto,
    Required,
    Named(String),
}

impl Serialize for ToolChoice {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Auto => serializer.serialize_str("auto"),
            Self::Required => serializer.serialize_str("required"),
            Self::Named(name) => {
                let mut state = serializer.serialize_struct("ToolChoice", 2)?;
                state.serialize_field("type", "tool")?;
                state.serialize_field("name", name)?;
                state.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for ToolChoice {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Wire {
            Mode(String),
            Named {
                #[serde(rename = "type")]
                kind: String,
                name: String,
            },
        }
        match Wire::deserialize(deserializer)? {
            Wire::Mode(mode) if mode == "auto" => Ok(Self::Auto),
            Wire::Mode(mode) if mode == "required" => Ok(Self::Required),
            Wire::Mode(mode) => Err(serde::de::Error::custom(format!(
                "unsupported toolChoice mode: {mode}"
            ))),
            Wire::Named { kind, name } if kind == "tool" => Ok(Self::Named(name)),
            Wire::Named { kind, .. } => Err(serde::de::Error::custom(format!(
                "unsupported toolChoice type: {kind}"
            ))),
        }
    }
}

/// Optional lifetime for an ephemeral provider prompt-cache breakpoint.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CacheTtl {
    #[serde(rename = "ephemeral")]
    Default,
    #[serde(rename = "5m")]
    FiveMinutes,
    #[serde(rename = "1h")]
    OneHour,
}

/// The wait scheduled after a provider rejected an attempt for rate limiting or overload.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitEvent {
    pub provider: String,
    pub model: String,
    pub status: u16,
    pub attempt: u64,
    pub will_retry: bool,
    pub retry_in_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_seconds: Option<u64>,
    #[serde(skip)]
    pub upstream_error: Option<RateLimitUpstreamError>,
}

/// Untrusted provider diagnostics available to a rate-limit observer. Both
/// fields require explicit access and are absent from serialized events.
#[derive(Clone, Debug)]
pub struct RateLimitUpstreamError {
    pub error_type: Option<SecretValue>,
    pub message: Option<SecretValue>,
}

type Observer<T> = Arc<dyn Fn(&T) + Send + Sync>;
pub type RateLimitCallback = Observer<RateLimitEvent>;

impl RateLimitEvent {
    /// Notify a provider observer without letting observer failure interrupt the request.
    pub fn report(&self, callback: &RateLimitCallback) {
        notify(Some(callback), self);
    }
}

/// A final upstream rejection. The untrusted response excerpt requires
/// explicit exposure by the observer and has redacted debug output.
#[derive(Clone, Debug)]
pub struct ProviderHttpRejection {
    pub status: u16,
    pub detail: Option<SecretValue>,
}

pub type ProviderHttpErrorCallback = Observer<ProviderHttpRejection>;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamStallPhase {
    BeforeContent,
    AfterContent,
}

/// Diagnostics for one stream that reached its first-content or silence deadline.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamStallEvent {
    pub provider: String,
    pub model: String,
    pub phase: StreamStallPhase,
    pub stall_ms: u64,
    pub attempt: u8,
    pub will_retry: bool,
    pub streamed_chars: usize,
    pub keep_alives: usize,
}

pub type StreamStallCallback = Observer<StreamStallEvent>;

impl StreamStallEvent {
    /// Notify the provider observer without interrupting the chat on observer failure.
    pub fn report(&self, callback: &StreamStallCallback) {
        notify(Some(callback), self);
    }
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
    pub on_provider_wait: Option<RateLimitCallback>,
    pub on_provider_http_error: Option<ProviderHttpErrorCallback>,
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
            on_provider_wait: None,
            on_provider_http_error: None,
            cancellation: CancellationToken::new(),
        }
    }
}

impl fmt::Debug for Chat {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Chat")
            .field("messages", &self.messages)
            .field("tools", &self.tools)
            .field("server_tools", &self.server_tools)
            .field("system", &self.system)
            .field("stream", &self.stream)
            .field("max_tokens", &self.max_tokens)
            .field("temperature", &self.temperature)
            .field("model", &self.model)
            .field("thinking", &self.thinking)
            .field("speed", &self.speed)
            .field("request_id", &self.request_id)
            .field("end_user_id", &self.end_user_id)
            .field("tool_choice", &self.tool_choice)
            .field("cache_ttl", &self.cache_ttl)
            .field("stop", &self.stop)
            .field("extra_body", &self.extra_body)
            .field("has_on_provider_wait", &self.on_provider_wait.is_some())
            .field(
                "has_on_provider_http_error",
                &self.on_provider_http_error.is_some(),
            )
            .finish()
    }
}

impl Chat {
    /// Notify the request owner before a planned retry. Observer failure does not interrupt chat.
    pub fn report_provider_wait(&self, event: &RateLimitEvent) {
        notify(self.on_provider_wait.as_ref(), event);
    }

    /// Notify the request owner of a final upstream HTTP response before returning the rejection.
    pub fn report_provider_http_error(&self, rejection: &ProviderHttpRejection) {
        notify(self.on_provider_http_error.as_ref(), rejection);
    }
}

fn notify<T>(callback: Option<&Observer<T>>, event: &T) {
    if let Some(callback) = callback {
        let _result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| callback(event)));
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
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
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

    fn estimate_image_input_tokens(&self, _image: ImageInputSize<'_>) -> ImageInputTokenEstimate {
        ImageInputTokenEstimate::UNKNOWN
    }
}
