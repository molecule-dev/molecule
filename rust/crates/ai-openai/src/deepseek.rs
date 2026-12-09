use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::LazyLock;
use std::time::Duration;

use molecule_api::ai::{
    AiProvider, Chat, ChatStream, ImageInputSize, ImageInputTokenEstimate, RateLimitCallback,
    StreamStallCallback,
};
use molecule_api::http::HttpError;
use molecule_api::middleware::validation::coerce_numeric_text;
use molecule_api_http::ai_transport::{OVERLOADED, RATE_LIMITED};
use regex_lite::Regex;
use url::Url;

use crate::{Api, Completions, OpenAi, Options, Vendor};

static CREDIT_ERROR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)insufficient balance|credit balance|payment required")
        .expect("static DeepSeek credit error matcher")
});
static CONTEXT_ERROR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)prompt is too long|too many tokens|token.*limit|context.*length")
        .expect("static DeepSeek context error matcher")
});

pub(crate) fn rejection_message(status: u16, detail: Option<&str>) -> Option<&'static str> {
    Some(match status {
        429 => RATE_LIMITED,
        401 => "AI service configuration error (HTTP 401) — the API key was rejected.",
        _ if status == 402 || detail.is_some_and(|text| CREDIT_ERROR.is_match(text)) => {
            "AI service is unavailable — provider credit balance too low."
        }
        400 if detail.is_some_and(|text| CONTEXT_ERROR.is_match(text)) => {
            "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."
        }
        400 => "AI request was invalid — check the model and request parameters.",
        500 | 502 | 503 | 504 | 529 => OVERLOADED,
        _ => return None,
    })
}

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
    pub fn new(key: Option<&str>, options: DeepSeekOptions) -> Result<Self, HttpError> {
        let path = if options.base_url.ends_with('/') && !options.completions_path.starts_with('/')
        {
            Cow::Owned(format!("/{}", options.completions_path))
        } else {
            Cow::Borrowed(options.completions_path.as_str())
        };
        let completions = Completions::new(&path, options.model_map)?;
        if options.first_token_timeout.is_zero() || options.stream_silence_timeout.is_zero() {
            return Err(HttpError::InvalidConfiguration);
        }
        let endpoint = format!("{}{}", options.base_url, options.completions_path);
        let native_vision_accounting = Url::parse(&endpoint).is_ok_and(|url| {
            url.scheme() == "https"
                && url.host_str() == Some("api.deepseek.com")
                && url.port().is_none()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && matches!(url.path(), "/v1/chat/completions" | "/chat/completions")
        });
        let config = Options {
            base_url: options.base_url,
            model: options.model,
            max_tokens: options.max_tokens,
            timeout: options.timeout,
            api: Some(Api::ChatCompletions),
            native_quota_semantics: Some(false),
        };
        let mut provider = OpenAi::for_vendor(key, config, Vendor::DeepSeek)?;
        provider.completions = Some(completions);
        provider.deepseek = Some(Transport {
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
    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var("DEEPSEEK_API_KEY").ok();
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
        Self::new(key.as_deref(), options)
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
