//! OpenAI Responses and Chat Completions over a bounded, cancellable HTTP stream.

mod request;
mod wire;

use std::net::IpAddr;
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::{StreamExt, stream};
use http::{HeaderValue, Method, header};
use molecule_api::ai::{AiProvider, Chat, ChatError, ChatStream, Event};
use molecule_api::http::HttpError;
use molecule_api_http::sse::{Frame, Reader};
use molecule_api_http::{Incoming, ServiceClient, json, send};
use serde_json::Value;
use tokio::sync::mpsc;
use url::Url;
use uuid::Uuid;

const DEFAULT_URL: &str = "https://api.openai.com";
const MAX_RETRIES: u64 = 3;
const API_ERROR: &str = "ai.error.apiError";
const GENERAL_ERROR: &str = "AI service error. Please try again.";

/// OpenAI wire protocol. OpenAI's own host defaults to Responses.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Api {
    Responses,
    ChatCompletions,
}

impl Api {
    fn path(self) -> &'static [&'static str] {
        match self {
            Self::Responses => &["v1", "responses"],
            Self::ChatCompletions => &["v1", "chat", "completions"],
        }
    }
}

/// Endpoint, model, whole-call deadline and output limits.
pub struct Options {
    pub base_url: String,
    pub model: String,
    pub max_tokens: u32,
    pub timeout: Duration,
    pub api: Option<Api>,
    pub native_quota_semantics: Option<bool>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_URL.to_owned(),
            model: "gpt-6-luna".to_owned(),
            max_tokens: 4_096,
            timeout: Duration::from_secs(300),
            api: None,
            native_quota_semantics: None,
        }
    }
}

/// A swappable OpenAI provider. Construction validates configuration without sending requests.
pub struct OpenAi {
    http: ServiceClient,
    origin: String,
    options: Options,
    api: Api,
    native_quota: bool,
}

type EventResult = Result<Event, ChatError>;
type Sender = mpsc::Sender<EventResult>;

impl OpenAi {
    /// Bond an explicit key. A local or compatible service may accept keyless requests.
    pub fn new(key: Option<&str>, options: Options) -> Result<Self, HttpError> {
        let url = Url::parse(&options.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        let host = url.host_str().ok_or(HttpError::InvalidConfiguration)?;
        let official = host == "api.openai.com";
        let private = host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<IpAddr>()
                .is_ok_and(|address| address.is_loopback());
        let key = key.filter(|value| !value.is_empty());
        if !(url.scheme() == "https" || url.scheme() == "http" && private)
            || options.model.is_empty()
            || options.max_tokens == 0
            || official && key.is_none()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let api = options.api.unwrap_or(if official {
            Api::Responses
        } else {
            Api::ChatCompletions
        });
        let native_quota = options
            .native_quota_semantics
            .unwrap_or(official || host.ends_with(".openai.azure.com"));
        let credential = key.map(|value| (header::AUTHORIZATION, format!("Bearer {value}")));
        let http = ServiceClient::new(url.as_str(), credential, options.timeout)?;
        Ok(Self {
            http,
            origin: url.origin().ascii_serialization(),
            options,
            api,
            native_quota,
        })
    }

    /// Resolve the standard OpenAI API key and, optionally, a compatible base URL.
    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var("OPENAI_API_KEY").ok();
        let mut options = Options::default();
        if let Ok(url) = std::env::var("OPENAI_BASE_URL") {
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
        let body = request::body(&mut params, &model, max_tokens, self.api);
        let endpoint = format!("{}/{}", self.origin, self.api.path().join("/"));
        let mut state = wire::State::new(model, request_id, params.end_user_id, endpoint);
        let response = match self.post(&body, &request_header).await {
            Ok(response) => response,
            Err(message) => return emit(tx, api_error(message)).await,
        };
        state.trace(["x-request-id", "request-id"].iter().find_map(|name| {
            response
                .headers()
                .get(*name)
                .and_then(|value| value.to_str().ok())
                .filter(|value| value.len() <= 200)
                .map(str::to_owned)
        }));
        if params.stream {
            receive(self.api, response, &mut state, tx).await
        } else {
            let result = match json::<Value>(response).await {
                Ok(data) => {
                    if let Some(error) = provider_error(&data) {
                        return emit(tx, error).await;
                    }
                    state.non_streaming(self.api, data)
                }
                Err(error) => Err(error),
            };
            match result {
                Ok(events) => forward(tx, events).await,
                Err(_) => emit(tx, api_error(GENERAL_ERROR)).await,
            }
        }
    }

    async fn post(&self, body: &Value, request_id: &HeaderValue) -> Result<Incoming, &'static str> {
        for attempt in 0..=MAX_RETRIES {
            let request = self
                .http
                .request(Method::POST, self.api.path())
                .map_err(|_| GENERAL_ERROR)?;
            let response = send(request.header("x-mol-request-id", request_id).json(body))
                .await
                .map_err(|_| GENERAL_ERROR)?;
            let status = response.status().as_u16();
            if response.status().is_success() {
                return Ok(response);
            }
            let delay = retry_after(response.headers().get(header::RETRY_AFTER), attempt);
            let detail = json::<Value>(response).await.unwrap_or(Value::Null);
            let quota = self.native_quota && status == 429 && quota_exhausted(&detail["error"]);
            if attempt < MAX_RETRIES && matches!(status, 429 | 503) && !quota {
                tokio::time::sleep(delay).await;
                continue;
            }
            return Err(rejection_message(status, quota, &detail["error"]));
        }
        Err(GENERAL_ERROR)
    }
}

impl AiProvider for OpenAi {
    fn name(&self) -> &str {
        "openai"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        // The caller starts the HTTP request by polling the stream.
        let cancel = params.cancellation.clone();
        let (tx, rx) = mpsc::channel(16);
        let drive = async move {
            let result = tokio::select! {
                biased;
                _ = tx.closed() => return,
                _ = cancel.cancelled() => Err(ChatError::Cancelled),
                result = tokio::time::timeout(self.options.timeout, self.run(params, &tx)) => {
                    match result { Ok(result) => result, Err(_) => emit(&tx, api_error(GENERAL_ERROR)).await }
                }
            };
            if let Err(error) = result {
                let _accepted = tx.send(Err(error)).await;
            }
        };
        let events = stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|event| (event, rx))
        });
        // Drive the request on the same task as the consumer. Dropping this stream also drops the
        // pending HTTP future, so no task can outlive a provider borrow or a disconnected client.
        let driver = stream::once(drive).filter_map(|()| async { None });
        Box::pin(stream::select(events, driver))
    }
}

async fn receive(
    api: Api,
    response: Incoming,
    state: &mut wire::State,
    tx: &Sender,
) -> Result<(), ChatError> {
    let mut reader = Reader::new(response);
    loop {
        match reader.next().await {
            Ok(Some(Frame::KeepAlive)) => emit(tx, Event::KeepAlive).await?,
            Ok(Some(Frame::Data { data, .. })) if data.trim() == "[DONE]" => {
                state.finish_marker(api);
                break;
            }
            Ok(Some(Frame::Data { data, .. })) => {
                let Ok(data) = serde_json::from_str::<Value>(&data) else {
                    continue;
                };
                if let Some(error) = provider_error(&data) {
                    return emit(tx, error).await;
                }
                match state.handle(api, data) {
                    Ok(events) => forward(tx, events).await?,
                    Err(_) => return emit(tx, api_error(GENERAL_ERROR)).await,
                }
            }
            Ok(None) => break,
            Err(_) => return emit(tx, api_error(GENERAL_ERROR)).await,
        }
    }
    match state.complete(api, true) {
        Ok(events) => forward(tx, events).await,
        Err(_) => emit(tx, api_error(GENERAL_ERROR)).await,
    }
}

async fn forward(tx: &Sender, events: Vec<Event>) -> Result<(), ChatError> {
    for event in events {
        emit(tx, event).await?;
    }
    Ok(())
}

async fn emit(tx: &Sender, event: Event) -> Result<(), ChatError> {
    tx.send(Ok(event)).await.map_err(|_| ChatError::Cancelled)
}

fn api_error(message: &str) -> Event {
    Event::Error {
        message: message.to_owned(),
        error_key: Some(API_ERROR.to_owned()),
    }
}

fn retry_after(value: Option<&HeaderValue>, attempt: u64) -> Duration {
    let requested = value
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            value.parse::<u64>().ok().or_else(|| {
                DateTime::parse_from_rfc2822(value).ok().map(|date| {
                    u64::try_from((date.to_utc() - Utc::now()).num_seconds()).unwrap_or(0)
                })
            })
        });
    let base = requested.map_or(1 << attempt, |value| value.min(60));
    let jitter = u64::from(Uuid::new_v4().as_bytes()[0]);
    Duration::from_millis(base * 1_000 + jitter)
}

fn error_code(error: &Value) -> Option<&str> {
    error["code"].as_str().or_else(|| error["type"].as_str())
}

fn quota_exhausted(error: &Value) -> bool {
    matches!(
        error_code(error),
        Some(
            "insufficient_quota"
                | "credit_balance_exhausted"
                | "organization_spend_limit_exceeded"
                | "project_spend_limit_exceeded"
                | "organization_usage_limit_exceeded"
        )
    )
}

fn rejection_message(status: u16, quota: bool, error: &Value) -> &'static str {
    match status {
        429 if quota => "AI service is unavailable right now. Please try again later.",
        429 => "AI rate limit exceeded. Please try again shortly.",
        401 => "AI service configuration error.",
        400 if context_limit(error) => "Conversation too long for the model's context window.",
        400 => "AI request was invalid — check the model and request parameters.",
        502 | 503 => "AI service is temporarily overloaded. Please try again in a moment.",
        _ => GENERAL_ERROR,
    }
}

fn context_limit(error: &Value) -> bool {
    error_code(error) == Some("context_length_exceeded")
        || error["message"].as_str().is_some_and(|message| {
            let message = message.to_ascii_lowercase();
            [
                "maximum context",
                "too many tokens",
                "prompt is too long",
                "context length",
            ]
            .iter()
            .any(|needle| message.contains(needle))
        })
}

fn provider_error(data: &Value) -> Option<Event> {
    let error = match data["type"].as_str() {
        Some("response.failed") => &data["response"]["error"],
        Some("error") => data,
        _ if !data["error"].is_null() => &data["error"],
        _ => return None,
    };
    let message = match error_code(error) {
        Some("rate_limit_exceeded" | "rate_limit_error" | "too_many_requests") => {
            rejection_message(429, false, error)
        }
        Some("overloaded_error" | "server_overloaded" | "overloaded") => {
            rejection_message(503, false, error)
        }
        _ if context_limit(error) => rejection_message(400, false, error),
        _ => GENERAL_ERROR,
    };
    Some(api_error(message))
}
