use std::collections::BTreeMap;
use std::time::Duration;

use molecule_api::ai::{AiProvider, Chat, ChatStream, RateLimitCallback};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions};

use crate::{Api, Completions, OpenAi, Options, Vendor};

/// Wire address, routing aliases, and native server tool policy for Zhipu GLM.
pub struct ZhipuOptions {
    pub base_url: String,
    pub completions_path: String,
    pub model: String,
    pub model_map: BTreeMap<String, String>,
    pub max_tokens: u32,
    pub timeout: Duration,
    pub supports_server_tools: bool,
}

impl Default for ZhipuOptions {
    fn default() -> Self {
        Self {
            base_url: "https://api.z.ai/api/paas".to_owned(),
            completions_path: "/v4/chat/completions".to_owned(),
            model: "glm-5.4".to_owned(),
            model_map: BTreeMap::new(),
            max_tokens: 4_096,
            timeout: Duration::from_secs(300),
            supports_server_tools: true,
        }
    }
}

/// Zhipu Chat Completions with native tool and metering semantics.
pub struct Zhipu(OpenAi);

impl Zhipu {
    pub fn new(key: Option<&str>, options: ZhipuOptions) -> Result<Self, HttpError> {
        let transport = Completions::new(&options.completions_path, options.model_map)?;
        let config = Options {
            base_url: options.base_url,
            model: options.model,
            max_tokens: options.max_tokens,
            timeout: options.timeout,
            api: Some(Api::ChatCompletions),
            native_quota_semantics: Some(true),
        };
        let mut provider = OpenAi::for_vendor(key, config, Vendor::Zhipu)?;
        provider.completions = Some(transport);
        provider.supports_server_tools = options.supports_server_tools;
        Ok(Self(provider))
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var("ZHIPU_API_KEY").ok();
        let mut options = ZhipuOptions::default();
        if let Ok(url) = std::env::var("ZHIPU_BASE_URL") {
            options.base_url = url;
        }
        if let Ok(path) = std::env::var("ZHIPU_COMPLETIONS_PATH") {
            options.completions_path = path;
        }
        Self::new(key.as_deref(), options)
    }

    /// Observe each upstream rate-limit or overload response before the retry decision is applied.
    pub fn with_rate_limit_observer(mut self, observer: RateLimitCallback) -> Self {
        self.0.rate_limit_observer = Some(observer);
        self
    }

    /// Register Zhipu's required API key definition with the application secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        let mut definition = Definition::required(
            "ZHIPU_API_KEY",
            "Zhipu AI API key — Create an API key in the Zhipu AI (BigModel) user center.",
        );
        definition.help_url = Some("https://open.bigmodel.cn/usercenter/apikeys".to_owned());
        definitions.register(definition);
    }
}

impl AiProvider for Zhipu {
    fn name(&self) -> &str {
        "zhipu"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.0.chat(params)
    }
}
