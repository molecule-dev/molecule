use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fmt;
use std::sync::LazyLock;
use std::time::Duration;

use http::HeaderValue;
use molecule_api::ai::{
    AiProvider, Chat, ChatStream, ImageInputSize, ImageInputTokenEstimate, RateLimitCallback,
    StreamStallCallback,
};
use molecule_api::data_store::query_integer;
use molecule_api::http::HttpError;
use molecule_api::middleware::validation::coerce_numeric_text;
use molecule_api::secrets::{
    ConfigNotConfigured, Definition, Definitions, SecretValue, environment,
};
use molecule_api_http::ai_transport::{GENERAL_ERROR, OVERLOADED, RATE_LIMITED};
use regex_lite::Regex;
use serde_json::Value;
use url::Url;

use crate::{Api, OpenAi, Options, Vendor};

const API_KEY: &str = "DEEPSEEK_API_KEY";
const CREDIT_MESSAGE: &str = "AI service is unavailable — provider credit balance too low.";
const CONTEXT_MESSAGE: &str = "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.";

static CREDIT_ERROR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)insufficient balance|credit balance|payment required")
        .expect("static DeepSeek credit error matcher")
});
static CONTEXT_ERROR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)prompt is too long|too many tokens|token.*limit|context.*length")
        .expect("static DeepSeek context error matcher")
});

const STREAM_ERRORS: [(&str, &str); 5] = [
    (r"(?i)rate.?limit|\b429\b|quota", RATE_LIMITED),
    (
        r"(?i)\b401\b|authentication|unauthorized",
        "AI service authentication/configuration error — the API key was rejected.",
    ),
    (
        r"(?i)context.?length|context.?window|too long|too many tokens|token.?limit",
        CONTEXT_MESSAGE,
    ),
    (
        r"(?i)insufficient balance|credit balance|payment required|\b402\b",
        CREDIT_MESSAGE,
    ),
    (
        r"(?i)overload|capacity|\b(?:500|502|503|504|529)\b",
        OVERLOADED,
    ),
];

static STREAM_ERROR_MATCHERS: LazyLock<[(Regex, &str); STREAM_ERRORS.len()]> =
    LazyLock::new(|| {
        STREAM_ERRORS.map(|(pattern, message)| {
            (
                Regex::new(pattern).expect("static DeepSeek streaming error matcher"),
                message,
            )
        })
    });

pub(crate) fn stream_rejection(frame: &Value) -> Option<&'static str> {
    let error = frame["error"].as_object()?;
    let code = match error.get("code").filter(|value| !value.is_null()) {
        Some(Value::Number(code)) => Cow::Owned(code.to_string()),
        Some(value) => Cow::Borrowed(value.as_str().unwrap_or_default()),
        None => Cow::Borrowed(
            error
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        ),
    };
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let detail = format!("{code} {message}");
    Some(
        STREAM_ERROR_MATCHERS
            .iter()
            .find_map(|(pattern, message)| pattern.is_match(&detail).then_some(*message))
            .unwrap_or(GENERAL_ERROR),
    )
}

pub(crate) fn rejection_message(status: u16, detail: Option<&str>) -> Option<&'static str> {
    Some(match status {
        429 => RATE_LIMITED,
        401 => "AI service configuration error (HTTP 401) — the API key was rejected.",
        _ if status == 402 || detail.is_some_and(|text| CREDIT_ERROR.is_match(text)) => {
            CREDIT_MESSAGE
        }
        400 if detail.is_some_and(|text| CONTEXT_ERROR.is_match(text)) => CONTEXT_MESSAGE,
        400 => "AI request was invalid — check the model and request parameters.",
        500 | 502 | 503 | 504 | 529 => OVERLOADED,
        _ => return None,
    })
}

pub(crate) fn retry_after_seconds(value: Option<&HeaderValue>) -> Option<u64> {
    let value = value?.to_str().ok()?;
    u64::try_from(query_integer(Some(value))?).ok()
}

/// Include the credential's public setup information in an app's configuration report.
pub fn register_definitions(definitions: &Definitions) {
    let mut key = Definition::required(
        API_KEY,
        "DeepSeek API key — Create an API key on the DeepSeek open platform.",
    );
    key.help_url = Some("https://platform.deepseek.com/api_keys".to_owned());
    key.example = Some("sk-...".to_owned());
    definitions.register(key);
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeepSeekConfigError {
    MissingCredential(ConfigNotConfigured),
    Transport(HttpError),
}

impl From<HttpError> for DeepSeekConfigError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

impl fmt::Display for DeepSeekConfigError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingCredential(error) => error.fmt(formatter),
            Self::Transport(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for DeepSeekConfigError {}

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
    pub on_rate_limit: Option<RateLimitCallback>,
    pub on_stream_stall: Option<StreamStallCallback>,
    pub wait_for_credit: bool,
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
            on_rate_limit: None,
            on_stream_stall: None,
            wait_for_credit: false,
        }
    }
}

pub(crate) struct Transport {
    pub(crate) endpoint: String,
    pub(crate) model_map: BTreeMap<String, String>,
    pub(crate) first_token_timeout: Duration,
    pub(crate) stream_silence_timeout: Duration,
    pub(crate) on_rate_limit: Option<RateLimitCallback>,
    pub(crate) on_stream_stall: Option<StreamStallCallback>,
    pub(crate) wait_for_credit: bool,
}

/// DeepSeek Chat Completions with native reasoning and usage projection.
pub struct DeepSeek {
    provider: OpenAi,
    native_vision_accounting: bool,
}

impl DeepSeek {
    pub fn new(key: Option<&str>, options: DeepSeekOptions) -> Result<Self, DeepSeekConfigError> {
        let key = key.filter(|key| !key.is_empty()).ok_or_else(|| {
            DeepSeekConfigError::MissingCredential(ConfigNotConfigured::new(
                API_KEY,
                Some("DeepSeek AI"),
            ))
        })?;
        let path = &options.completions_path;
        if !(path.is_empty() || path.starts_with('/') || options.base_url.ends_with('/'))
            || path.split('/').any(|part| {
                matches!(part, "." | "..")
                    || !part
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
            })
            || options.model_map.values().any(String::is_empty)
            || options.first_token_timeout.is_zero()
            || options.stream_silence_timeout.is_zero()
        {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let endpoint = format!("{}{path}", options.base_url);
        let url = Url::parse(&endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        let native_vision_accounting = url.scheme() == "https"
            && url.host_str() == Some("api.deepseek.com")
            && url.port().is_none()
            && matches!(url.path(), "/v1/chat/completions" | "/chat/completions");
        let config = Options {
            base_url: url.as_str().to_owned(),
            model: options.model,
            max_tokens: options.max_tokens,
            timeout: options.timeout,
            api: Some(Api::ChatCompletions),
            native_quota_semantics: Some(false),
        };
        let mut provider = OpenAi::for_vendor(Some(key), config, Vendor::DeepSeek)?;
        provider.deepseek = Some(Transport {
            endpoint: url.into(),
            model_map: options.model_map,
            first_token_timeout: options.first_token_timeout,
            stream_silence_timeout: options.stream_silence_timeout,
            on_rate_limit: options.on_rate_limit,
            on_stream_stall: options.on_stream_stall,
            wait_for_credit: options.wait_for_credit,
        });
        Ok(Self {
            provider,
            native_vision_accounting,
        })
    }

    /// Resolve the configured key, endpoint, completions path, and stream deadlines.
    pub fn from_env() -> Result<Self, DeepSeekConfigError> {
        let key = environment(API_KEY);
        let mut options = DeepSeekOptions::default();
        if let Ok(url) = std::env::var("DEEPSEEK_BASE_URL") {
            options.base_url = url;
        }
        if let Ok(path) = std::env::var("DEEPSEEK_COMPLETIONS_PATH") {
            options.completions_path = path;
        }
        let bound = |name, fallback| {
            std::env::var(name)
                .ok()
                .as_deref()
                .and_then(stream_deadline)
                .unwrap_or(fallback)
        };
        options.first_token_timeout = bound(
            "MOL_DEEPSEEK_FIRST_TOKEN_TIMEOUT_MS",
            options.first_token_timeout,
        );
        options.stream_silence_timeout = bound(
            "MOL_DEEPSEEK_STREAM_SILENCE_TIMEOUT_MS",
            options.stream_silence_timeout,
        );
        Self::new(key.as_ref().map(SecretValue::expose), options)
    }
}

fn stream_deadline(raw: &str) -> Option<Duration> {
    let milliseconds = coerce_numeric_text(raw);
    if milliseconds > 0.0 && milliseconds <= f64::from(i32::MAX) {
        Duration::try_from_secs_f64(milliseconds.max(1.0) / 1000.0).ok()
    } else {
        None
    }
}

impl AiProvider for DeepSeek {
    fn name(&self) -> &str {
        "deepseek"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.provider.chat(params)
    }

    fn estimate_image_input_tokens(&self, image: ImageInputSize<'_>) -> ImageInputTokenEstimate {
        let upstream = self.provider.upstream_model(image.model);
        let supported_media = ["image/jpeg", "image/png", "image/gif", "image/webp"]
            .iter()
            .any(|media_type| image.media_type.eq_ignore_ascii_case(media_type));
        if self.native_vision_accounting
            && matches!(upstream, "deepseek-flash" | "deepseek-v4-flash-vision-exp")
            && supported_media
        {
            // DeepSeek documents a 1,024-token upper bound per supported image.
            ImageInputTokenEstimate::upper_bound(1024.0)
        } else {
            ImageInputTokenEstimate::UNKNOWN
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_deadlines_follow_the_published_timer_range() {
        assert_eq!(stream_deadline(" 250 "), Some(Duration::from_millis(250)));
        assert_eq!(stream_deadline("0x10"), Some(Duration::from_millis(16)));
        assert_eq!(stream_deadline("0.5"), Some(Duration::from_millis(1)));
        assert_eq!(
            stream_deadline("2147483647"),
            Some(Duration::from_millis(2_147_483_647))
        );
        for invalid in ["", "0", "-5", "Infinity", "NaN", "2147483648", "x"] {
            assert_eq!(stream_deadline(invalid), None);
        }
    }
}
