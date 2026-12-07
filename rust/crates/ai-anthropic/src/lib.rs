//! Anthropic Messages with streaming usage, bounded tool input, and caller cancellation.

mod request;
mod wire;

use std::time::Duration;

use http::{HeaderName, HeaderValue, Method, header};
use molecule_api::ai::{AiProvider, Chat, ChatError, ChatStream, Event, ResponseMeta};
use molecule_api::http::HttpError;
use molecule_api_http::ai_transport::{
    GENERAL_ERROR, OVERLOADED, RATE_LIMITED, Sender, api_error, chat_stream, emit, forward,
    retry_after, secure_endpoint,
};
use molecule_api_http::sse::{Frame, Reader};
use molecule_api_http::{Incoming, ServiceClient, json, send};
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
            model: "claude-opus-5-5".to_owned(),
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
}

impl Anthropic {
    pub fn new(key: Option<&str>, options: Options) -> Result<Self, HttpError> {
        let url = Url::parse(&options.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        let key = key.filter(|value| !value.is_empty());
        if !secure_endpoint(&url)
            || options.model.is_empty()
            || options.max_tokens == 0
            || url.host_str() == Some("api.anthropic.com") && key.is_none()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let auth = key.map(|value| (HeaderName::from_static("x-api-key"), value.to_owned()));
        let http = ServiceClient::new(url.as_str(), auth, options.timeout)?;
        let endpoint = format!("{}/v1/messages", url.origin().ascii_serialization());
        Ok(Self {
            http,
            options,
            endpoint,
        })
    }

    /// Resolve the configured Anthropic credential and optional custom endpoint.
    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var("ANTHROPIC_API_KEY").ok();
        let mut options = Options::default();
        if let Ok(url) = std::env::var("ANTHROPIC_BASE_URL") {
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
        let response = match self.post(&body, &request_header, &beta).await {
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
            let delay = retry_after(response.headers().get(header::RETRY_AFTER), attempt);
            let detail = json::<Value>(response).await.unwrap_or_default();
            if matches!(status, 429 | 503 | 529) && attempt < MAX_RETRIES {
                tokio::time::sleep(delay).await;
                continue;
            }
            return Err(rejection(status, &detail["error"]));
        }
        Err(GENERAL_ERROR)
    }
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

fn rejection(status: u16, detail: &Value) -> &'static str {
    match status {
        429 => RATE_LIMITED,
        401 => "AI service configuration error.",
        400 => {
            let detail = detail["message"]
                .as_str()
                .unwrap_or_default()
                .to_ascii_lowercase();
            if [
                "prompt is too long",
                "too many tokens",
                "context length",
                "token limit",
            ]
            .iter()
            .any(|phrase| detail.contains(phrase))
            {
                "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."
            } else if ["credit balance", "billing"]
                .iter()
                .any(|phrase| detail.contains(phrase))
            {
                "AI service is unavailable — provider credit balance too low."
            } else {
                "AI request was invalid — check the model and request parameters."
            }
        }
        503 | 529 => OVERLOADED,
        _ => GENERAL_ERROR,
    }
}
