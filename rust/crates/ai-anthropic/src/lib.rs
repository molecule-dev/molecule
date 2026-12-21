//! Anthropic Messages with streaming usage, bounded tool input, and caller cancellation.

mod request;
mod wire;

use std::time::Duration;

use http::{HeaderName, HeaderValue, Method, header};
use molecule_api::ai::{
    AiProvider, Chat, ChatError, ChatStream, Event, ProviderHttpRejection, RateLimitCallback,
    RateLimitEvent, RateLimitUpstreamError, ResponseMeta,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::ai_transport::{
    GENERAL_ERROR, OVERLOADED, RATE_LIMITED, Sender, api_error, chat_stream, emit, forward,
    secure_endpoint,
};
use molecule_api_http::sse::{Frame, Reader};
use molecule_api_http::{Incoming, ServiceClient, body as response_body, json, send};
use serde_json::Value;
use url::Url;
use uuid::Uuid;

pub use request::tool_id;

const PATH: &[&str] = &["v1", "messages"];
const VENDOR_VERSION: &str = "2023-06-01";
const MAX_RETRIES: u64 = 3;

/// Anthropic base URL and per-request defaults.
pub struct Options {
    pub base_url: String,
    pub model: String,
    pub max_tokens: u32,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            base_url: "https://api.anthropic.com".to_owned(),
            // The TypeScript bond's default (@molecule/api-ai-anthropic): the current
            // Opus in the ai-models catalog. The two literals move in the same change.
            model: "claude-opus-5-6".to_owned(),
            max_tokens: 4_096,
            timeout: Duration::from_secs(300),
        }
    }
}

/// Provider for Anthropic's Messages API and compatible endpoints.
pub struct Anthropic {
    http: ServiceClient,
    options: Options,
    endpoint: String,
    rate_limit_observer: Option<RateLimitCallback>,
}

impl Anthropic {
    pub fn new(key: Option<&str>, options: Options) -> Result<Self, HttpError> {
        let url = Url::parse(&options.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        let key = key.filter(|value| !value.is_empty());
        let official = url
            .host_str()
            .is_some_and(|host| host.trim_end_matches('.') == "api.anthropic.com");
        if !secure_endpoint(&url)
            || options.model.is_empty()
            || options.max_tokens == 0
            || official && key.is_none()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let auth = key.map(|value| (HeaderName::from_static("x-api-key"), value.to_owned()));
        let http = ServiceClient::new(url.as_str(), auth, options.timeout)?;
        let endpoint = format!(
            "{}{}/v1/messages",
            url.origin().ascii_serialization(),
            url.path().trim_end_matches('/')
        );
        Ok(Self {
            http,
            options,
            endpoint,
            rate_limit_observer: None,
        })
    }

    /// Observe each upstream rate-limit or overload response before the retry decision is applied.
    pub fn with_rate_limit_observer(mut self, observer: RateLimitCallback) -> Self {
        self.rate_limit_observer = Some(observer);
        self
    }

    /// Register Anthropic's required API key definition with the application secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        let mut definition = Definition::required(
            "ANTHROPIC_API_KEY",
            "Anthropic API key — Create a key in the Anthropic Console under Settings → API keys.",
        );
        definition.help_url = Some("https://console.anthropic.com/settings/keys".to_owned());
        definition.example = Some("sk-ant-api03-...".to_owned());
        definitions.register(definition);
    }

    /// Resolve the configured Anthropic credential and optional custom endpoint.
    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var("ANTHROPIC_API_KEY").ok();
        let mut options = Options::default();
        if let Ok(url) = std::env::var("ANTHROPIC_BASE_URL")
            && !url.is_empty()
        {
            options.base_url = url;
        }
        Self::new(key.as_deref(), options)
    }

    async fn run(&self, mut params: Chat, tx: &Sender) -> Result<(), ChatError> {
        let model = params
            .model
            .take()
            .unwrap_or_else(|| self.options.model.clone());
        let max_tokens = params.max_tokens.unwrap_or(self.options.max_tokens);
        if model.is_empty()
            || max_tokens == 0
            || params.temperature.is_some_and(|value| !value.is_finite())
        {
            return Err(HttpError::InvalidRequest.into());
        }
        let request_id = params
            .request_id
            .take()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        if request_id.is_empty() || request_id.len() > 200 {
            return Err(HttpError::InvalidRequest.into());
        }
        let request_header =
            HeaderValue::from_str(&request_id).map_err(|_| HttpError::InvalidRequest)?;
        let (body, beta) = request::body(&mut params, &model, max_tokens);
        let response = match self
            .post(&body, &request_header, &beta, &params, &model)
            .await
        {
            Ok(response) => response,
            Err(message) => return emit(tx, api_error(message)).await,
        };
        let trace_id = ["request-id", "x-request-id"].iter().find_map(|name| {
            response
                .headers()
                .get(*name)
                .and_then(|value| value.to_str().ok())
                .filter(|value| value.len() <= 200)
                .map(str::to_owned)
        });
        let mut state = wire::State::new(
            ResponseMeta {
                request_id: Some(request_id),
                trace_id,
                endpoint: Some(self.endpoint.clone()),
                ..ResponseMeta::default()
            },
            params.end_user_id,
        );
        if params.stream {
            receive(response, &mut state, tx).await
        } else {
            match json::<Value>(response)
                .await
                .and_then(|value| state.full(&value))
            {
                Ok(events) => forward(tx, events).await,
                Err(_) => emit(tx, api_error(GENERAL_ERROR)).await,
            }
        }
    }

    async fn post(
        &self,
        body: &Value,
        request_id: &HeaderValue,
        beta: &str,
        params: &Chat,
        model: &str,
    ) -> Result<Incoming, &'static str> {
        for attempt in 0..=MAX_RETRIES {
            let mut request = self
                .http
                .request(Method::POST, PATH)
                .map_err(|_| GENERAL_ERROR)?
                .header("anthropic-version", VENDOR_VERSION)
                .header("x-mol-request-id", request_id)
                .json(body);
            if !beta.is_empty() {
                request = request.header("anthropic-beta", beta);
            }
            let response = send(request).await.map_err(|_| GENERAL_ERROR)?;
            if response.status().is_success() {
                return Ok(response);
            }
            let status = response.status().as_u16();
            let retry_after_seconds =
                parse_retry_after_seconds(response.headers().get(header::RETRY_AFTER));
            let rejected = response_body(response).await.unwrap_or_default();
            let parsed = serde_json::from_slice::<Value>(&rejected).ok();
            let rate_limited = matches!(status, 429 | 503 | 529);
            let will_retry = rate_limited && attempt < MAX_RETRIES;
            let delay = if will_retry {
                retry_delay_ms(retry_after_seconds, attempt)
            } else {
                Duration::ZERO
            };
            if rate_limited
                && (self.rate_limit_observer.is_some()
                    || will_retry && params.on_provider_wait.is_some())
            {
                let event = RateLimitEvent {
                    provider: self.name().to_owned(),
                    model: model.to_owned(),
                    status,
                    attempt: attempt + 1,
                    will_retry,
                    retry_in_ms: u64::try_from(delay.as_millis())
                        .expect("provider backoff fits in milliseconds"),
                    retry_after_seconds,
                    upstream_error: parse_upstream_error(parsed.as_ref(), &rejected),
                };
                if let Some(observer) = &self.rate_limit_observer {
                    event.report(observer);
                }
                if will_retry {
                    params.report_provider_wait(&event);
                }
            }
            if will_retry {
                tokio::time::sleep(delay).await;
                continue;
            }
            let diagnostic = error_detail(parsed.as_ref(), &rejected);
            if params.on_provider_http_error.is_some() {
                let excerpt = diagnostic.map_or_else(
                    || format!("HTTP {status}"),
                    |text| text.chars().take(500).collect(),
                );
                params.report_provider_http_error(&ProviderHttpRejection {
                    status,
                    detail: Some(SecretValue::new(excerpt)),
                });
            }
            return Err(rejection(status, diagnostic.unwrap_or_default()));
        }
        Err(GENERAL_ERROR)
    }
}

fn parse_retry_after_seconds(value: Option<&HeaderValue>) -> Option<u64> {
    let raw = value?.to_str().ok()?.trim();
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    raw.parse::<u64>().ok()
}

fn retry_delay_ms(retry_after_seconds: Option<u64>, attempt: u64) -> Duration {
    let base_ms = match retry_after_seconds {
        Some(seconds) => seconds.saturating_mul(1_000).min(60_000),
        None => 1_000_u64
            .saturating_mul(1_u64 << attempt.min(5))
            .min(30_000),
    };
    let bytes = Uuid::new_v4();
    let jitter_ms = u64::from(u16::from_le_bytes([
        bytes.as_bytes()[0],
        bytes.as_bytes()[1],
    ])) % 500;
    Duration::from_millis(base_ms + jitter_ms)
}

fn parse_upstream_error(parsed: Option<&Value>, rejected: &[u8]) -> Option<RateLimitUpstreamError> {
    let Some(parsed) = parsed else {
        let trimmed = std::str::from_utf8(rejected).ok()?.trim();
        if trimmed.is_empty() || trimmed.chars().count() > 500 {
            return None;
        }
        return Some(RateLimitUpstreamError {
            error_type: None,
            message: Some(SecretValue::new(trimmed.to_owned())),
        });
    };
    let error = parsed.get("error")?.as_object()?;
    let error_type = error
        .get("type")
        .and_then(Value::as_str)
        .or_else(|| error.get("code").and_then(Value::as_str))
        .filter(|value| !value.is_empty())
        .map(|value| SecretValue::new(value.to_owned()));
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(|value| SecretValue::new(value.chars().take(500).collect::<String>()));
    if error_type.is_none() && message.is_none() {
        return None;
    }
    Some(RateLimitUpstreamError {
        error_type,
        message,
    })
}

fn error_detail<'a>(parsed: Option<&'a Value>, rejected: &'a [u8]) -> Option<&'a str> {
    if let Some(message) = parsed
        .and_then(|value| value.get("error"))
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        return Some(message);
    }
    if parsed.is_none() {
        let text = std::str::from_utf8(rejected).ok()?;
        let len = text.encode_utf16().count();
        if (1..200).contains(&len) {
            return Some(text);
        }
    }
    None
}

impl AiProvider for Anthropic {
    fn name(&self) -> &str {
        "anthropic"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        chat_stream(params, self.options.timeout, move |params, tx| async move {
            self.run(params, &tx).await
        })
    }
}

async fn receive(
    response: Incoming,
    state: &mut wire::State,
    tx: &Sender,
) -> Result<(), ChatError> {
    let mut reader = Reader::new(response);
    loop {
        match reader.next().await {
            Ok(Some(Frame::KeepAlive)) => emit(tx, Event::KeepAlive).await?,
            Ok(Some(Frame::Data { data, .. })) => {
                let Ok(data) = serde_json::from_str::<Value>(&data) else {
                    continue;
                };
                if data["type"] == "error" {
                    let message = match data["error"]["type"].as_str() {
                        Some("overloaded_error") => OVERLOADED,
                        Some("rate_limit_error") => RATE_LIMITED,
                        _ => GENERAL_ERROR,
                    };
                    return emit(tx, api_error(message)).await;
                }
                match state.handle(&data) {
                    Ok(event) => emit(tx, event).await?,
                    Err(_) => return emit(tx, api_error(GENERAL_ERROR)).await,
                }
                if state.complete() {
                    return Ok(());
                }
            }
            Ok(None) | Err(_) => return emit(tx, api_error(GENERAL_ERROR)).await,
        }
    }
}

fn has_ordered_terms(haystack: &str, first: &str, second: &str) -> bool {
    haystack
        .find(first)
        .is_some_and(|index| haystack[index + first.len()..].contains(second))
}

fn rejection(status: u16, detail: &str) -> &'static str {
    match status {
        429 => RATE_LIMITED,
        401 => "AI service configuration error.",
        400 => {
            let detail = detail.to_ascii_lowercase();
            if detail.contains("prompt is too long")
                || detail.contains("too many tokens")
                || has_ordered_terms(&detail, "token", "limit")
                || has_ordered_terms(&detail, "context", "length")
            {
                "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."
            } else if detail.contains("credit balance") || detail.contains("billing") {
                "AI service is unavailable — provider credit balance too low."
            } else {
                "AI request was invalid — check the model and request parameters."
            }
        }
        503 | 529 => OVERLOADED,
        _ => GENERAL_ERROR,
    }
}
