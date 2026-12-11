use std::time::Duration;

use molecule_api::ai::{AiProvider, Chat, ChatStream, RateLimitCallback};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions, SecretValue};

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

    /// Observe each upstream rate-limit or overload response before the retry decision is applied.
    pub fn with_rate_limit_observer(mut self, observer: RateLimitCallback) -> Self {
        self.0.rate_limit_observer = Some(observer);
        self
    }

    /// Register optional local AI endpoint configuration definitions.
    pub fn register_secrets(definitions: &Definitions) {
        let mut base_url = Definition::required(
            "LOCAL_AI_BASE_URL",
            "Base URL of the OpenAI-compatible local endpoint, including the version segment (e.g. http://localhost:11434/v1 for Ollama).",
        );
        base_url.required = false;
        base_url.default = Some(SecretValue::new("http://localhost:11434/v1"));
        base_url.example = Some("http://localhost:11434/v1".to_owned());
        definitions.register(base_url);

        let mut api_key = Definition::required(
            "LOCAL_AI_API_KEY",
            "Optional API key for the local endpoint. Most local servers ignore auth; leave unset to run keyless.",
        );
        api_key.required = false;
        definitions.register(api_key);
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
