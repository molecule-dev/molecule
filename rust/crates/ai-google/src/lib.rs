//! Gemini chat over the Generative Language REST API and its native SSE stream.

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

const HOST: &str = "generativelanguage.googleapis.com";
const DEFAULT_ENDPOINT: &str = "https://generativelanguage.googleapis.com/v1beta";
const MAX_RETRIES: u64 = 3;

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
}

impl Google {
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
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var("GOOGLE_AI_API_KEY").ok();
        let mut options = Options::default();
        if let Ok(url) = std::env::var("GOOGLE_AI_BASE_URL") {
            options.base_url = url;
        }
        if let Ok(model) = std::env::var("GOOGLE_AI_MODEL") {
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
        let response = match self.post(&operation, &header, &body, params.stream).await {
            Ok(response) => response,
            Err(message) => return emit(tx, api_error(message)).await,
        };
        let mut state = wire::State::new(ResponseMeta {
            request_id: Some(request_id),
            endpoint: Some(self.endpoint.clone()),
            trace_id: ["x-request-id", "x-goog-request-id"]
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
                    Ok(Some(Frame::Data { data, .. })) if data == "[DONE]" => {
                        state.complete = true;
                        break;
                    }
                    Ok(Some(Frame::Data { data, .. })) => {
                        let Ok(chunk) = serde_json::from_str::<Value>(&data) else {
                            return emit(tx, api_error(GENERAL_ERROR)).await;
                        };
                        if let Some(message) = upstream_error(&chunk) {
                            return emit(tx, api_error(message)).await;
                        }
                        match state.update(&chunk, end_user, true) {
                            Ok(events) => forward(tx, events).await?,
                            Err(_) => return emit(tx, api_error(GENERAL_ERROR)).await,
                        }
                    }
                    Ok(Some(Frame::KeepAlive)) => emit(tx, Event::KeepAlive).await?,
                    Ok(None) => break,
                    Err(_) => return emit(tx, api_error(GENERAL_ERROR)).await,
                }
            }
            if !state.complete {
                return emit(tx, api_error(GENERAL_ERROR)).await;
            }
        } else {
            let Ok(data) = json::<Value>(response).await else {
                return emit(tx, api_error(GENERAL_ERROR)).await;
            };
            if let Some(message) = upstream_error(&data) {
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
        request_id: &HeaderValue,
        body: &Value,
        stream: bool,
    ) -> Result<Incoming, &'static str> {
        for attempt in 0..=MAX_RETRIES {
            let mut request = self
                .http
                .request(Method::POST, &["models", operation])
                .map_err(|_| GENERAL_ERROR)?;
            if stream {
                request = request.query(&[("alt", "sse")]);
            }
            let response = send(request.header("x-mol-request-id", request_id).json(body))
                .await
                .map_err(|_| GENERAL_ERROR)?;
            let status = response.status().as_u16();
            if (200..300).contains(&status) {
                return Ok(response);
            }
            let delay = retry_after(response.headers().get(header::RETRY_AFTER), attempt);
            let error = json::<Value>(response).await.ok();
            if attempt < MAX_RETRIES && matches!(status, 429 | 500 | 503) {
                tokio::time::sleep(delay).await;
                continue;
            }
            return Err(error
                .as_ref()
                .and_then(upstream_error)
                .unwrap_or_else(|| rejection(status)));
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

fn upstream_error(data: &Value) -> Option<&'static str> {
    let error = data.get("error").filter(|error| error.is_object())?;
    Some(match error["status"].as_str() {
        Some("RESOURCE_EXHAUSTED") => RATE_LIMITED,
        Some("UNAVAILABLE") => OVERLOADED,
        _ => error["code"]
            .as_u64()
            .and_then(|status| u16::try_from(status).ok())
            .map_or(GENERAL_ERROR, rejection),
    })
}

fn rejection(status: u16) -> &'static str {
    match status {
        429 => RATE_LIMITED,
        503 | 529 => OVERLOADED,
        400 => "AI request was invalid — check the model and request parameters.",
        401 | 403 => "AI service configuration error.",
        _ => GENERAL_ERROR,
    }
}
