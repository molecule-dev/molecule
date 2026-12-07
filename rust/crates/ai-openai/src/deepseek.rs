use std::collections::BTreeMap;
use std::time::Duration;

use molecule_api::ai::{AiProvider, Chat, ChatStream};
use molecule_api::http::HttpError;

use crate::{Api, OpenAi, Options, Vendor};

/// Input model aliases, HTTPS endpoint, and timeout policy for a DeepSeek provider.
pub struct DeepSeekOptions {
    pub base_url: String,
    pub completions_path: String,
    pub model: String,
    pub model_map: BTreeMap<String, String>,
    pub max_tokens: u32,
    pub timeout: Duration,
    pub first_token_timeout: Duration,
    pub stream_silence_timeout: Duration,
}

impl Default for DeepSeekOptions {
    fn default() -> Self {
        Self {
            base_url: "https://api.deepseek.com".to_owned(),
            completions_path: "/v1/chat/completions".to_owned(),
            model: "deepseek-flash".to_owned(),
            model_map: BTreeMap::new(),
            max_tokens: 4_096,
            timeout: Duration::from_secs(300),
            first_token_timeout: Duration::from_secs(45),
            stream_silence_timeout: Duration::from_secs(60),
        }
    }
}

pub(crate) struct Transport {
    pub(crate) path: Vec<String>,
    pub(crate) model_map: BTreeMap<String, String>,
    pub(crate) first_token_timeout: Duration,
    pub(crate) stream_silence_timeout: Duration,
}

/// DeepSeek Chat Completions with native reasoning and usage projection.
pub struct DeepSeek(OpenAi);

impl DeepSeek {
    pub fn new(key: Option<&str>, options: DeepSeekOptions) -> Result<Self, HttpError> {
        let path = options
            .completions_path
            .strip_prefix('/')
            .ok_or(HttpError::InvalidConfiguration)?;
        let path = path.split('/').map(str::to_owned).collect::<Vec<_>>();
        if options.first_token_timeout.is_zero() || options.stream_silence_timeout.is_zero()
            || path.iter().any(|segment| segment.is_empty() || !segment.bytes().all(|byte| matches!(byte, b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_')))
            || options.model_map.values().any(String::is_empty)
        { return Err(HttpError::InvalidConfiguration); }
        let config = Options {
            base_url: options.base_url,
            model: options.model,
            max_tokens: options.max_tokens,
            timeout: options.timeout,
            api: Some(Api::ChatCompletions),
            native_quota_semantics: Some(false),
        };
        let mut provider = OpenAi::for_vendor(key, config, Vendor::DeepSeek)?;
        provider.deepseek = Some(Transport {
            path,
            model_map: options.model_map,
            first_token_timeout: options.first_token_timeout,
            stream_silence_timeout: options.stream_silence_timeout,
        });
        Ok(Self(provider))
    }

    /// Resolve the configured DeepSeek key, endpoint, and optional completions path.
    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var("DEEPSEEK_API_KEY").ok();
        let mut options = DeepSeekOptions::default();
        if let Ok(url) = std::env::var("DEEPSEEK_BASE_URL") {
            options.base_url = url;
        }
        if let Ok(path) = std::env::var("DEEPSEEK_COMPLETIONS_PATH") {
            options.completions_path = path;
        }
        Self::new(key.as_deref(), options)
    }
}

impl AiProvider for DeepSeek {
    fn name(&self) -> &str {
        "deepseek"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.0.chat(params)
    }
}
