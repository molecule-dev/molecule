//! Provider-neutral contracts for bounded task and conversation journeys.

use std::{fmt, sync::Arc};

use async_trait::async_trait;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
pub use tokio_util::sync::CancellationToken;

use crate::{
    ai::{CacheTtl, Event, Message, Thinking, Tool, Usage},
    bond::{Category, DefaultProvider, Registry},
    i18n::{TranslateOptions, translate},
};

pub const AI_AGENTS: Category<dyn Provider> = Category::new("ai-agents");

pub type Config = Map<String, Value>;
pub type EventObserver = Arc<dyn Fn(&Event) + Send + Sync>;

/// Input starts with a single task or an existing conversation.
#[derive(Clone)]
pub enum Conversation {
    Task(String),
    Messages(Vec<Message>),
}

#[async_trait]
pub trait AgentTool: Send + Sync {
    fn definition(&self) -> Tool;
    async fn execute(&self, input: Value, cancel: CancellationToken) -> Result<Value, String>;
}

#[derive(Clone)]
pub struct RunInput {
    pub conversation: Conversation,
    pub tools: Vec<Arc<dyn AgentTool>>,
    pub system: Option<String>,
    pub max_steps: Option<u32>,
    pub model: Option<String>,
    pub max_tokens: Option<u32>,
    pub provider: Option<String>,
    pub temperature: Option<f64>,
    pub thinking: Option<Thinking>,
    pub stream: Option<bool>,
    pub cache_ttl: Option<CacheTtl>,
    pub max_tool_result_chars: Option<usize>,
    pub final_synthesis_on_budget_exhaustion: bool,
    pub cancellation: CancellationToken,
    pub on_event: Option<EventObserver>,
}

impl RunInput {
    pub fn new(conversation: Conversation) -> Self {
        Self {
            conversation,
            tools: Vec::new(),
            system: None,
            max_steps: None,
            model: None,
            max_tokens: None,
            provider: None,
            temperature: None,
            thinking: None,
            stream: None,
            cache_ttl: None,
            max_tool_result_chars: None,
            final_synthesis_on_budget_exhaustion: false,
            cancellation: CancellationToken::new(),
            on_event: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub input: Value,
    pub result: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub tool_calls: Vec<ToolCall>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub output: String,
    pub steps: Vec<Step>,
    pub usage: Usage,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Progress {
    pub steps: Vec<Step>,
    pub usage: Usage,
}

pub struct RunFailure {
    pub message: String,
    pub progress: Box<Progress>,
}

impl fmt::Debug for RunFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RunFailure")
            .field("usage", &self.progress.usage)
            .field("steps", &self.progress.steps.len())
            .finish_non_exhaustive()
    }
}

impl fmt::Display for RunFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for RunFailure {}

#[async_trait]
pub trait Provider: Send + Sync {
    fn name(&self) -> &str;
    async fn run(&self, input: RunInput) -> Result<RunResult, RunFailure>;
}

#[derive(Debug, PartialEq, Eq)]
pub struct ProviderError {
    pub key: &'static str,
    pub message: String,
}

impl fmt::Display for ProviderError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for ProviderError {}

pub fn set_provider(registry: &Registry, provider: Arc<dyn Provider>) {
    registry.bond(AI_AGENTS, provider);
}

pub fn set_named_provider(
    registry: &Registry,
    name: impl Into<String>,
    provider: Arc<dyn Provider>,
) {
    registry.bond_named(AI_AGENTS, name, provider);
}

pub fn get_provider(registry: &Registry) -> Option<Arc<dyn Provider>> {
    match registry.default_or_only_named(AI_AGENTS) {
        DefaultProvider::Selected(provider) => Some(provider),
        DefaultProvider::Missing | DefaultProvider::Ambiguous => None,
    }
}

pub fn get_provider_by_name(registry: &Registry, name: &str) -> Option<Arc<dyn Provider>> {
    registry.get_named(AI_AGENTS, name)
}

pub fn get_all_providers(registry: &Registry) -> IndexMap<String, Arc<dyn Provider>> {
    registry.named_in_order(AI_AGENTS).into_iter().collect()
}

pub fn has_provider(registry: &Registry, name: Option<&str>) -> bool {
    match name.filter(|name| !name.is_empty()) {
        Some(name) => get_provider_by_name(registry, name).is_some(),
        None => get_provider(registry).is_some(),
    }
}

pub fn require_provider(registry: &Registry) -> Result<Arc<dyn Provider>, ProviderError> {
    let (key, fallback) = match registry.default_or_only_named(AI_AGENTS) {
        DefaultProvider::Selected(provider) => return Ok(provider),
        DefaultProvider::Ambiguous => (
            "ai-agents.error.ambiguousProvider",
            "Multiple named AI agents providers are bonded and no default was set. Use getProviderByName(name) to select one.",
        ),
        DefaultProvider::Missing => (
            "ai-agents.error.noProvider",
            "AI agents provider not configured. Bond an ai-agents provider first.",
        ),
    };
    Err(ProviderError {
        key,
        message: translate(
            registry,
            key,
            None,
            TranslateOptions {
                default_value: Some(fallback),
                ..Default::default()
            },
        ),
    })
}
