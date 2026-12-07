use std::collections::BTreeMap;
use std::time::Duration;

use molecule_api::ai::{AiProvider, Chat, ChatStream};
use molecule_api::http::HttpError;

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
}

impl AiProvider for Zhipu {
    fn name(&self) -> &str {
        "zhipu"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.0.chat(params)
    }
}
