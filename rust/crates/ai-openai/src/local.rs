use std::time::Duration;

use molecule_api::ai::{AiProvider, Chat, ChatStream};
use molecule_api::http::HttpError;

use crate::{Api, OpenAi, Options, Vendor};

/// Local OpenAI-compatible inference URL, model, and request deadline.
pub struct LocalOptions {
    /// Include the server's API version prefix, for example `http://localhost:11434/v1`.
    pub base_url: String,
    pub model: String,
    pub timeout: Duration,
}

impl Default for LocalOptions {
    fn default() -> Self {
        Self {
            base_url: "http://localhost:11434/v1".to_owned(),
            model: "llama3.1".to_owned(),
            timeout: Duration::from_secs(300),
        }
    }
}

/// A local or self-hosted OpenAI-compatible chat backend.
pub struct Local(OpenAi);

impl Local {
    pub fn new(key: Option<&str>, options: LocalOptions) -> Result<Self, HttpError> {
        let config = Options {
            base_url: options.base_url,
            model: options.model,
            max_tokens: 4_096,
            timeout: options.timeout,
            api: Some(Api::ChatCompletions),
            native_quota_semantics: Some(false),
        };
        Ok(Self(OpenAi::for_vendor(key, config, Vendor::Local)?))
    }

    /// Resolve the local fallback URL, optional credential, and default model.
    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var("LOCAL_AI_API_KEY").ok();
        let mut options = LocalOptions::default();
        if let Ok(url) =
            std::env::var("LOCAL_AI_BASE_URL").or_else(|_| std::env::var("OLLAMA_BASE_URL"))
        {
            options.base_url = url;
        }
        if let Ok(model) = std::env::var("LOCAL_AI_MODEL") {
            options.model = model;
        }
        Self::new(key.as_deref(), options)
    }
}

impl AiProvider for Local {
    fn name(&self) -> &str {
        "local"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.0.chat(params)
    }
}
