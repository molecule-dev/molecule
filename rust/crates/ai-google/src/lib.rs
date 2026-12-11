//! Gemini chat over the Generative Language REST API and its native SSE stream.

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
    retry_delay, secure_endpoint,
};
use molecule_api_http::sse::{Frame, Reader};
use molecule_api_http::{Incoming, ServiceClient, body as response_body, json, send};
use serde_json::Value;
use url::Url;
use uuid::Uuid;

const HOST: &str = "generativelanguage.googleapis.com";
const DEFAULT_ENDPOINT: &str = "https://generativelanguage.googleapis.com/v1beta";
const MAX_RETRIES: u64 = 3;
const CONTEXT_LENGTH_ERROR: &str = "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.";
const INVALID_REQUEST_ERROR: &str =
    "AI request was invalid — check the model and request parameters.";
const CONFIGURATION_ERROR: &str = "AI service configuration error.";

/// Register Google AI's required API key definition with the application secrets registry.
pub fn register_secrets(definitions: &Definitions) {
    let mut definition = Definition::required(
        "GOOGLE_AI_API_KEY",
        "Google AI (Gemini) API key — Create a Gemini API key in Google AI Studio.",
    );
    definition.help_url = Some("https://aistudio.google.com/apikey".to_owned());
    definition.example = Some("AIza...".to_owned());
    definitions.register(definition);
}

/// Connection and bounded request settings for Gemini.
pub struct Options {
    pub base_url: String,
    pub model: String,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_ENDPOINT.to_owned(),
            model: "gemini-4-hydrogen".to_owned(),
            timeout: Duration::from_secs(300),
        }
    }
}

/// Gemini's native API bond with validated configuration and redacted transport errors.
pub struct Google {
    options: Options,
    endpoint: String,
    http: ServiceClient,
    rate_limit_observer: Option<RateLimitCallback>,
}

impl Google {
    /// Register Google AI's required API key definition with the application secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        register_secrets(definitions);
    }

    /// Install the API key as a sensitive header. Local compatible endpoints can be keyless.
    pub fn new(key: Option<&str>, options: Options) -> Result<Self, HttpError> {
        let url = Url::parse(&options.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        let key = key.filter(|value| !value.is_empty());
        if !secure_endpoint(&url)
            || !valid_model(&options.model)
            || url
                .host_str()
                .is_some_and(|host| host.trim_end_matches('.') == HOST)
                && key.is_none()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential =
            key.map(|value| (HeaderName::from_static("x-goog-api-key"), value.to_owned()));
        let http = ServiceClient::new(url.as_str(), credential, options.timeout)?;
        let endpoint = url.as_str().trim_end_matches('/').to_owned();
        Ok(Self {
            options,
            endpoint,
            http,
            rate_limit_observer: None,
        })
    }

    /// Observe each upstream rate-limit or overload response (429/503) before retry sleep.
    pub fn with_rate_limit_observer(mut self, observer: RateLimitCallback) -> Self {
        self.rate_limit_observer = Some(observer);
        self
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var("GOOGLE_AI_API_KEY").ok();
        let mut options = Options::default();
        if let Ok(url) = std::env::var("GOOGLE_AI_BASE_URL")
            && !url.is_empty()
        {
            options.base_url = url;
        }
        if let Ok(model) = std::env::var("GOOGLE_AI_MODEL")
            && !model.is_empty()
        {
            options.model = model;
        }
        Self::new(key.as_deref(), options)
    }

    async fn run(&self, mut params: Chat, tx: &Sender) -> Result<(), ChatError> {
        let model = params
            .model
            .take()
            .unwrap_or_else(|| self.options.model.clone());
        if !valid_model(&model)
            || params.max_tokens == Some(0)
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
        let header = HeaderValue::from_str(&request_id).map_err(|_| HttpError::InvalidRequest)?;
        let method = if params.stream {
            "streamGenerateContent"
        } else {
            "generateContent"
        };
        let operation = format!("{model}:{method}");
        let body = request::build(&mut params, &model);
        let response = match self.post(&operation, &model, &header, &body, &params).await {
            Ok(response) => response,
            Err(message) => return emit(tx, api_error(message)).await,
        };
        let mut state = wire::State::new(ResponseMeta {
            request_id: Some(request_id),
            endpoint: Some(self.endpoint.clone()),
            trace_id: ["x-request-id", "request-id", "x-goog-request-id"]
                .iter()
                .find_map(|name| {
                    response
                        .headers()
                        .get(*name)
                        .and_then(|value| value.to_str().ok())
                        .filter(|value| value.len() <= 200)
                        .map(str::to_owned)
                }),
            ..ResponseMeta::default()
        });
        let end_user = params.end_user_id.as_deref();
        if params.stream {
            let mut reader = Reader::new(response);
            loop {
                match reader.next().await {
                    Ok(Some(Frame::Data { data, .. })) if data.trim() == "[DONE]" => break,
                    Ok(Some(Frame::Data { data, .. })) => {
                        let Ok(chunk) = serde_json::from_str::<Value>(&data) else {
                            continue;
                        };
                        if let Some(message) = stream_error_message(&chunk) {
                            return emit(tx, api_error(message)).await;
                        }
                        match state.update(&chunk, end_user, true) {
                            Ok(events) if events.is_empty() => {
                                emit(tx, Event::KeepAlive).await?;
                            }
                            Ok(events) => forward(tx, events).await?,
                            Err(_) => return emit(tx, api_error(GENERAL_ERROR)).await,
                        }
                    }
                    Ok(Some(Frame::KeepAlive)) => emit(tx, Event::KeepAlive).await?,
                    Ok(None) => break,
                    Err(_) => return emit(tx, api_error(GENERAL_ERROR)).await,
                }
            }
        } else {
            let Ok(data) = json::<Value>(response).await else {
                return emit(tx, api_error(GENERAL_ERROR)).await;
            };
            if let Some(message) = stream_error_message(&data) {
                return emit(tx, api_error(message)).await;
            }
            match state.update(&data, end_user, false) {
                Ok(events) => forward(tx, events).await?,
                Err(_) => return emit(tx, api_error(GENERAL_ERROR)).await,
            }
        }
        emit(tx, state.done()).await
    }

    async fn post(
        &self,
        operation: &str,
        model: &str,
        request_id: &HeaderValue,
        body: &Value,
        params: &Chat,
    ) -> Result<Incoming, &'static str> {
        for attempt in 0..=MAX_RETRIES {
            let mut request = self
                .http
                .request(Method::POST, &["models", operation])
                .map_err(|_| GENERAL_ERROR)?;
            if params.stream {
                request = request.query(&[("alt", "sse")]);
            }
            let response = send(request.header("x-mol-request-id", request_id).json(body))
                .await
                .map_err(|_| GENERAL_ERROR)?;
            let status = response.status().as_u16();
            if (200..300).contains(&status) {
                return Ok(response);
            }
            let retry_after_secs =
                parse_retry_after_seconds(response.headers().get(header::RETRY_AFTER));
            let rejected = response_body(response).await.unwrap_or_default();
            let parsed = serde_json::from_slice::<Value>(&rejected).ok();
            let retryable = matches!(status, 429 | 500 | 503);
            let will_retry = retryable && attempt < MAX_RETRIES;
            let delay = if will_retry {
                retry_delay(retry_after_secs, attempt)
            } else {
                Duration::ZERO
            };
            // 500 INTERNAL is a transient server fault, not a capacity signal —
            // only 429/503 reach the rate-limit observers.
            if matches!(status, 429 | 503)
                && (self.rate_limit_observer.is_some()
                    || will_retry && params.on_provider_wait.is_some())
            {
                let event = RateLimitEvent {
                    provider: self.name().to_owned(),
                    model: model.to_owned(),
                    status,
                    attempt: attempt + 1,
                    will_retry,
                    retry_in_ms: u64::try_from(delay.as_millis()).unwrap_or(u64::MAX),
                    retry_after_seconds: retry_after_secs,
                    upstream_error: parse_upstream_error(parsed.as_ref(), &rejected),
                };
                if let Some(observer) = self.rate_limit_observer.as_ref() {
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
            let raw_text = std::str::from_utf8(&rejected)
                .ok()
                .filter(|text| parsed.is_none() && (1..200).contains(&text.len()));
            let detail = parsed
                .as_ref()
                .and_then(|value| value["error"]["message"].as_str())
                .filter(|text| !text.is_empty())
                .or(raw_text);
            if params.on_provider_http_error.is_some() {
                let excerpt = detail.map_or_else(
                    || format!("HTTP {status}"),
                    |text| text.chars().take(500).collect(),
                );
                params.report_provider_http_error(&ProviderHttpRejection {
                    status,
                    detail: Some(SecretValue::new(excerpt)),
                });
            }
            return Err(http_rejection(status, detail));
        }
        Err(GENERAL_ERROR)
    }
}

impl AiProvider for Google {
    fn name(&self) -> &str {
        "google"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        chat_stream(params, self.options.timeout, move |params, tx| async move {
            self.run(params, &tx).await
        })
    }
}

fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 128
        && model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn parse_retry_after_seconds(value: Option<&HeaderValue>) -> Option<u64> {
    value?.to_str().ok()?.trim().parse::<u64>().ok()
}

fn parse_upstream_error(parsed: Option<&Value>, raw: &[u8]) -> Option<RateLimitUpstreamError> {
    if let Some(value) = parsed {
        let error = value.get("error").filter(|entry| entry.is_object())?;
        let error_type = error["type"]
            .as_str()
            .or_else(|| error["code"].as_str())
            .or_else(|| error["status"].as_str())
            .filter(|text| !text.is_empty())
            .map(|text| SecretValue::new(text.to_owned()));
        let message = error["message"]
            .as_str()
            .filter(|text| !text.is_empty())
            .map(|text| SecretValue::new(text.chars().take(500).collect::<String>()));
        if error_type.is_none() && message.is_none() {
            return None;
        }
        return Some(RateLimitUpstreamError {
            error_type,
            message,
        });
    }
    let trimmed = std::str::from_utf8(raw).ok()?.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 500 {
        return None;
    }
    Some(RateLimitUpstreamError {
        error_type: None,
        message: Some(SecretValue::new(trimmed.to_owned())),
    })
}

fn stream_error_message(data: &Value) -> Option<&'static str> {
    let error = data.get("error").filter(|error| error.is_object())?;
    let status = error["status"].as_str().unwrap_or_default();
    let code = match &error["code"] {
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.clone(),
        _ => String::new(),
    };
    let message = error["message"].as_str().unwrap_or_default();
    let lower = format!("{status} {code} {message}").to_ascii_lowercase();
    if lower.contains("unavailable")
        || lower.contains("overload")
        || lower.contains("capacity")
        || lower.contains("503")
        || lower.contains("529")
    {
        Some(OVERLOADED)
    } else if lower.contains("resource_exhausted")
        || lower.contains("429")
        || lower.contains("quota")
        || contains_rate_limit(&lower)
    {
        Some(RATE_LIMITED)
    } else {
        Some(GENERAL_ERROR)
    }
}

fn contains_rate_limit(lower: &str) -> bool {
    lower.match_indices("rate").any(|(idx, _)| {
        let rest = &lower[idx + 4..];
        rest.starts_with("limit")
            || rest
                .chars()
                .next()
                .is_some_and(|ch| rest[ch.len_utf8()..].starts_with("limit"))
    })
}

fn is_context_length_error(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    lower.contains("token count")
        || lower.contains("exceeds the maximum")
        || lower.contains("too many tokens")
        || lower.contains("input token")
        || lower
            .find("context")
            .is_some_and(|start| lower[start + "context".len()..].contains("length"))
}

fn http_rejection(status: u16, detail: Option<&str>) -> &'static str {
    match status {
        429 => RATE_LIMITED,
        401 | 403 => CONFIGURATION_ERROR,
        400 if detail.is_some_and(is_context_length_error) => CONTEXT_LENGTH_ERROR,
        400 => INVALID_REQUEST_ERROR,
        500 | 503 => OVERLOADED,
        _ => GENERAL_ERROR,
    }
}
