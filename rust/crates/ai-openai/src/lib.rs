//! OpenAI Responses and Chat Completions over a bounded, cancellable HTTP stream.

mod alibaba;
mod deepseek;
mod local;
mod minimax;
mod moonshot;
mod request;
mod wire;
mod xai;
mod zhipu;

use std::time::Duration;
use std::{borrow::Cow, collections::BTreeMap};

use http::{HeaderValue, Method, header};
use molecule_api::ai::{
    AiProvider, Chat, ChatError, ChatStream, Event, ProviderHttpRejection, RateLimitCallback,
    RateLimitEvent, RateLimitUpstreamError, StreamStallCallback, StreamStallEvent,
    StreamStallPhase,
};
use molecule_api::http::HttpError;
use molecule_api::middleware::validation::trim_coercion_whitespace;
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::ai_transport::{
    GENERAL_ERROR, OVERLOADED, RATE_LIMITED, Sender, api_error, chat_stream, emit, forward,
    retry_after_seconds, retry_delay, secure_endpoint,
};
use molecule_api_http::sse::{Frame, Reader};
use molecule_api_http::{Incoming, ServiceClient, body as response_body, json, send};
use serde_json::Value;
use tokio::time::Instant;
use url::Url;
use uuid::Uuid;

pub use alibaba::{Alibaba, AlibabaOptions};
pub use deepseek::{
    DeepSeek, DeepSeekConfigError, DeepSeekOptions,
    register_definitions as register_deepseek_definitions,
};
pub use local::{Local, LocalOptions};
pub use minimax::{MiniMax, MiniMaxOptions};
pub use moonshot::{Moonshot, MoonshotOptions};
pub use xai::{Xai, XaiConfigError, XaiOptions};
pub use zhipu::{Zhipu, ZhipuOptions};

const DEFAULT_URL: &str = "https://api.openai.com";
const MAX_RETRIES: u64 = 3;
const INCOMPLETE_RESPONSE: &str = "AI response ended before completion. Please try again.";

enum RequestError {
    Rejected(&'static str),
    RejectedStatus(u16),
    FirstTokenStall,
}

struct StreamBounds<'a> {
    started: Instant,
    first_token_deadline: Instant,
    silence: Duration,
    observer: StallObserver<'a>,
}

#[derive(Clone, Copy)]
struct StallObserver<'a> {
    callback: Option<&'a StreamStallCallback>,
    provider: &'a str,
    model: &'a str,
    attempt: u8,
}

impl StallObserver<'_> {
    fn report(
        self,
        phase: StreamStallPhase,
        elapsed: Duration,
        streamed_chars: usize,
        keep_alives: usize,
    ) {
        if let Some(callback) = self.callback {
            StreamStallEvent {
                provider: self.provider.to_owned(),
                model: self.model.to_owned(),
                phase,
                stall_ms: elapsed.as_millis().try_into().unwrap_or(u64::MAX),
                attempt: self.attempt + 1,
                will_retry: phase == StreamStallPhase::BeforeContent && self.attempt == 0,
                streamed_chars,
                keep_alives,
            }
            .report(callback);
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Vendor {
    Alibaba,
    OpenAi,
    Xai,
    DeepSeek,
    Local,
    MiniMax,
    Moonshot,
    Zhipu,
}

impl Vendor {
    fn name(self) -> &'static str {
        match self {
            Self::Alibaba => "alibaba",
            Self::OpenAi => "openai",
            Self::Xai => "xai",
            Self::DeepSeek => "deepseek",
            Self::Local => "local",
            Self::MiniMax => "minimax",
            Self::Moonshot => "moonshot",
            Self::Zhipu => "zhipu",
        }
    }

    fn host(self) -> &'static str {
        match self {
            Self::Alibaba => "dashscope-us.aliyuncs.com",
            Self::OpenAi => "api.openai.com",
            Self::Xai => "api.x.ai",
            Self::DeepSeek => "api.deepseek.com",
            Self::Local => "localhost",
            Self::MiniMax => "api.minimax.io",
            Self::Moonshot => "api.moonshot.ai",
            Self::Zhipu => "api.z.ai",
        }
    }

    fn checked_tools(self) -> bool {
        matches!(self, Self::DeepSeek | Self::Moonshot | Self::Zhipu)
    }
}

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
    vendor: Vendor,
    official: bool,
    deepseek: Option<deepseek::Transport>,
    rate_limit_observer: Option<RateLimitCallback>,
    completions: Option<Completions>,
    supports_server_tools: bool,
    max_retries: u64,
    retry_until_cancelled: bool,
}

struct Completions {
    path: Vec<String>,
    model_map: BTreeMap<String, String>,
}

impl Completions {
    fn new(path: &str, model_map: BTreeMap<String, String>) -> Result<Self, HttpError> {
        let path = path
            .strip_prefix('/')
            .ok_or(HttpError::InvalidConfiguration)?
            .split('/')
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if path.iter().any(|segment| {
            segment.is_empty()
                || !segment.bytes().all(
                    |byte| matches!(byte, b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_'),
                )
        }) || model_map.values().any(String::is_empty)
        {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self { path, model_map })
    }
}

impl OpenAi {
    fn upstream_model<'a>(&'a self, model: &'a str) -> &'a str {
        self.completions
            .as_ref()
            .and_then(|settings| settings.model_map.get(model))
            .or_else(|| self.deepseek.as_ref()?.model_map.get(model))
            .map_or(model, String::as_str)
    }

    /// Bond an explicit key. A local or compatible service may accept keyless requests.
    pub fn new(key: Option<&str>, options: Options) -> Result<Self, HttpError> {
        Self::for_vendor(key, options, Vendor::OpenAi)
    }

    fn for_vendor(key: Option<&str>, options: Options, vendor: Vendor) -> Result<Self, HttpError> {
        let url = Url::parse(&options.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        let host = url.host_str().ok_or(HttpError::InvalidConfiguration)?;
        let host = host.trim_end_matches('.');
        let official = host == vendor.host()
            || vendor == Vendor::Moonshot && host == "api.moonshot.cn"
            || vendor == Vendor::MiniMax && host == "api.minimaxi.com"
            || vendor == Vendor::Alibaba && alibaba::is_official_host(host);
        let key = key.filter(|value| !value.is_empty());
        if !secure_endpoint(&url)
            || options.model.is_empty()
            || options.max_tokens == 0
            || (official && vendor != Vendor::Local
                || matches!(
                    vendor,
                    Vendor::Alibaba
                        | Vendor::DeepSeek
                        | Vendor::MiniMax
                        | Vendor::Moonshot
                        | Vendor::Zhipu
                ))
                && key.is_none()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let api = options
            .api
            .unwrap_or(if official && vendor == Vendor::OpenAi {
                Api::Responses
            } else {
                Api::ChatCompletions
            });
        let native_quota = options.native_quota_semantics.unwrap_or(
            vendor == Vendor::OpenAi && (official || host.ends_with(".openai.azure.com")),
        );
        let credential = key.map(|value| (header::AUTHORIZATION, format!("Bearer {value}")));
        let http = ServiceClient::new(url.as_str(), credential, options.timeout)?;
        Ok(Self {
            http,
            origin: format!(
                "{}{}",
                url.origin().ascii_serialization(),
                url.path().trim_end_matches('/')
            ),
            options,
            api,
            native_quota,
            vendor,
            official,
            deepseek: None,
            rate_limit_observer: None,
            completions: None,
            supports_server_tools: true,
            max_retries: MAX_RETRIES,
            retry_until_cancelled: false,
        })
    }

    /// Observe each upstream rate-limit or overload response before the retry decision is applied.
    pub fn with_rate_limit_observer(mut self, observer: RateLimitCallback) -> Self {
        self.rate_limit_observer = Some(observer);
        self
    }

    /// Register OpenAI's required API key definition with the application secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        let mut definition = Definition::required(
            "OPENAI_API_KEY",
            "OpenAI API key — Create a secret key on the OpenAI platform (API keys page).",
        );
        definition.help_url = Some("https://platform.openai.com/api-keys".to_owned());
        definition.example = Some("sk-proj-...".to_owned());
        definitions.register(definition);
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
        if !self.supports_server_tools {
            params.server_tools.clear();
        }
        let api = self.api_for(&params);
        let minimax_line = (self.vendor == Vendor::MiniMax)
            .then(|| minimax::model_line(&model))
            .transpose()?;
        if minimax_line == Some(minimax::ModelLine::Legacy) && api == Api::ChatCompletions {
            minimax::retain_legacy_content(&mut params);
        }
        let transport = self.deepseek.as_ref();
        let completions = self
            .completions
            .as_ref()
            .filter(|_| api == Api::ChatCompletions);
        let path = completions.map_or_else(
            || {
                if self.vendor == Vendor::Local {
                    vec!["chat", "completions"]
                } else {
                    api.path().to_vec()
                }
            },
            |settings| settings.path.iter().map(String::as_str).collect(),
        );
        let remote_model = self.upstream_model(&model);
        let mut body = request::body(&mut params, remote_model, max_tokens, api, self.vendor);
        if self.vendor == Vendor::Zhipu {
            // Zhipu allocates an upstream request ID unless the body supplies the caller ID.
            body["request_id"] = request_id.clone().into();
        }
        if self.vendor == Vendor::Moonshot {
            match api {
                Api::ChatCompletions => moonshot::configure_chat(&mut body, &model, &params),
                Api::Responses => moonshot::configure_responses(&mut body, &model, &params),
            }
        }
        if self.vendor == Vendor::Alibaba && api == Api::ChatCompletions {
            alibaba::configure_chat(&mut body, &params);
        }
        if let Some(line) = minimax_line {
            match api {
                Api::ChatCompletions => minimax::configure_chat(&mut body, line, &params),
                Api::Responses => minimax::configure_responses(&mut body, &request_id),
            }
        }
        let endpoint = transport.map_or_else(
            || format!("{}/{}", self.origin, path.join("/")),
            |settings| settings.endpoint.clone(),
        );
        let first = transport
            .filter(|_| params.stream)
            .map(|settings| settings.first_token_timeout);
        for attempt in 0..=u8::from(first.is_some()) {
            let observer = StallObserver {
                callback: transport.and_then(|settings| settings.on_stream_stall.as_ref()),
                provider: self.name(),
                model: remote_model,
                attempt,
            };
            let (response, started) = match self
                .post(&path, &body, &request_header, first, &params, remote_model)
                .await
            {
                Ok(response) => response,
                Err(RequestError::Rejected(message)) => return emit(tx, api_error(message)).await,
                Err(RequestError::RejectedStatus(status)) => {
                    return emit(
                        tx,
                        api_error(&format!(
                            "AI service error (HTTP {status}). Please try again."
                        )),
                    )
                    .await;
                }
                Err(RequestError::FirstTokenStall) => {
                    observer.report(
                        StreamStallPhase::BeforeContent,
                        first.unwrap_or_default(),
                        0,
                        0,
                    );
                    if attempt == 0 {
                        continue;
                    }
                    return emit(tx, api_error(INCOMPLETE_RESPONSE)).await;
                }
            };
            let mut state = wire::State::new(
                remote_model.to_owned(),
                request_id.clone(),
                params.end_user_id.clone(),
                endpoint.clone(),
                self.vendor,
            );
            state.trace(
                ["x-request-id", "request-id", "x-ds-trace-id"]
                    .iter()
                    .find_map(|name| {
                        response
                            .headers()
                            .get(*name)
                            .and_then(|value| value.to_str().ok())
                            .filter(|value| value.len() <= 200)
                            .map(str::to_owned)
                    }),
            );
            if params.stream {
                let bounds = transport.map(|settings| StreamBounds {
                    started,
                    first_token_deadline: started + settings.first_token_timeout,
                    silence: settings.stream_silence_timeout,
                    observer,
                });
                let complete = receive(api, self.vendor, response, &mut state, tx, bounds).await?;
                if complete {
                    return Ok(());
                }
                continue;
            }
            let result = match json::<Value>(response).await {
                Ok(data) => {
                    if let Some(error) = provider_error(&data, self.vendor) {
                        return emit(tx, error).await;
                    }
                    state.non_streaming(api, data)
                }
                Err(error) => Err(error),
            };
            return match result {
                Ok(events) => forward(tx, events).await,
                Err(_) => emit(tx, api_error(GENERAL_ERROR)).await,
            };
        }
        emit(tx, api_error(INCOMPLETE_RESPONSE)).await
    }

    fn api_for(&self, params: &Chat) -> Api {
        if matches!(
            self.vendor,
            Vendor::Alibaba | Vendor::MiniMax | Vendor::Xai | Vendor::Moonshot
        ) && self.official
            && !params.server_tools.is_empty()
        {
            Api::Responses
        } else {
            self.api
        }
    }

    async fn post(
        &self,
        path: &[&str],
        body: &Value,
        request_id: &HeaderValue,
        first_token_timeout: Option<Duration>,
        params: &Chat,
        model: &str,
    ) -> Result<(Incoming, Instant), RequestError> {
        let mut attempt = 0_u64;
        let mut credit_attempt = 0_u64;
        let provider_observer = self
            .deepseek
            .as_ref()
            .and_then(|settings| settings.on_rate_limit.as_ref())
            .or(self.rate_limit_observer.as_ref());
        loop {
            let request = if self.deepseek.is_some() {
                self.http.request_endpoint(Method::POST)
            } else {
                self.http
                    .request(Method::POST, path)
                    .map_err(|_| RequestError::Rejected(GENERAL_ERROR))?
            };
            let started = Instant::now();
            let pending = send(request.header("x-mol-request-id", request_id).json(body));
            let response = match first_token_timeout {
                Some(limit) => tokio::time::timeout_at(started + limit, pending)
                    .await
                    .map_err(|_| RequestError::FirstTokenStall)?,
                None => pending.await,
            }
            .map_err(|_| RequestError::Rejected(GENERAL_ERROR))?;
            let status = response.status().as_u16();
            if response.status().is_success() {
                return Ok((response, started));
            }
            let header = response.headers().get(header::RETRY_AFTER);
            let retry_after = if matches!(self.vendor, Vendor::DeepSeek | Vendor::Xai) {
                deepseek::retry_after_seconds(header)
            } else {
                retry_after_seconds(header)
            };
            let rejected = response_body(response).await.unwrap_or_default();
            let parsed = serde_json::from_slice::<Value>(&rejected).ok();
            let detail = parsed.as_ref().unwrap_or(&Value::Null);
            let quota = self.native_quota
                && status == 429
                && quota_exhausted(&detail["error"], self.vendor);
            let credit_wait = status == 402
                && self
                    .deepseek
                    .as_ref()
                    .is_some_and(|settings| settings.wait_for_credit);
            let rate_limited = matches!(status, 429 | 503);
            let will_retry = credit_wait
                || (rate_limited && self.retry_until_cancelled)
                || (rate_limited && attempt < self.max_retries && !quota);
            let retry_attempt = if credit_wait { credit_attempt } else { attempt };
            let delay = if will_retry {
                let requested = retry_after.or_else(|| {
                    matches!(self.vendor, Vendor::DeepSeek | Vendor::Xai)
                        .then(|| (1_u64 << retry_attempt.min(5)).min(30))
                });
                retry_delay(requested, retry_attempt)
            } else {
                Duration::ZERO
            };
            if (rate_limited || credit_wait)
                && (provider_observer.is_some() || will_retry && params.on_provider_wait.is_some())
            {
                let event = RateLimitEvent {
                    provider: self.name().to_owned(),
                    model: model.to_owned(),
                    status,
                    attempt: retry_attempt.saturating_add(1),
                    will_retry,
                    retry_in_ms: u64::try_from(delay.as_millis())
                        .expect("provider backoff fits in milliseconds"),
                    retry_after_seconds: retry_after,
                    upstream_error: rate_limit_detail(parsed.as_ref(), &rejected, self.vendor),
                };
                if let Some(observer) = provider_observer {
                    event.report(observer);
                }
                if will_retry {
                    params.report_provider_wait(&event);
                }
            }
            if will_retry {
                if credit_wait {
                    credit_attempt = credit_attempt.saturating_add(1);
                } else {
                    attempt += 1;
                }
                tokio::time::sleep(delay).await;
                continue;
            }
            let raw_text = std::str::from_utf8(&rejected)
                .ok()
                .filter(|text| parsed.is_none() && (1..200).contains(&text.encode_utf16().count()));
            let diagnostic = if self.vendor == Vendor::Xai {
                xai::diagnostic(detail, raw_text)
            } else {
                detail["error"]["message"]
                    .as_str()
                    .filter(|text| !text.is_empty())
                    .or(raw_text)
                    .map(Cow::Borrowed)
            };
            let diagnostic = diagnostic.as_deref();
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
            if self.vendor == Vendor::DeepSeek {
                return Err(deepseek::rejection_message(status, diagnostic)
                    .map_or(RequestError::RejectedStatus(status), RequestError::Rejected));
            }
            if self.vendor == Vendor::Xai {
                return Err(RequestError::Rejected(xai::rejection_message(
                    status, diagnostic,
                )));
            }
            if self.vendor == Vendor::Alibaba {
                return Err(RequestError::Rejected(alibaba::rejection_message(
                    status, quota, diagnostic,
                )));
            }
            let message = if status == 404 && self.vendor == Vendor::Local {
                "Local AI endpoint or model not found. Is the server running and the model pulled?"
            } else if status == 403 && self.vendor == Vendor::Local {
                "AI service configuration error."
            } else if matches!(
                self.vendor,
                Vendor::MiniMax | Vendor::Moonshot | Vendor::Zhipu
            ) {
                compat_rejection_message(status, quota, diagnostic)
            } else {
                rejection_message(status, quota, &detail["error"])
            };
            return Err(RequestError::Rejected(message));
        }
    }
}

impl AiProvider for OpenAi {
    fn name(&self) -> &str {
        self.vendor.name()
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        chat_stream(params, self.options.timeout, move |params, tx| async move {
            self.run(params, &tx).await
        })
    }
}

async fn receive(
    api: Api,
    vendor: Vendor,
    response: Incoming,
    state: &mut wire::State,
    tx: &Sender,
    bounds: Option<StreamBounds<'_>>,
) -> Result<bool, ChatError> {
    let mut reader = Reader::new(response);
    let mut content_started = false;
    let mut streamed_chars = 0_usize;
    let mut keep_alives = 0_usize;
    loop {
        let reply = match &bounds {
            Some(bounds) => {
                let waiting_since = Instant::now();
                let deadline = if content_started {
                    waiting_since + bounds.silence
                } else {
                    bounds.first_token_deadline
                };
                match tokio::time::timeout_at(deadline, reader.next()).await {
                    Ok(reply) => reply,
                    Err(_) => {
                        if !content_started {
                            bounds.observer.report(
                                StreamStallPhase::BeforeContent,
                                bounds.started.elapsed(),
                                streamed_chars,
                                keep_alives,
                            );
                            return Ok(false);
                        }
                        bounds.observer.report(
                            StreamStallPhase::AfterContent,
                            waiting_since.elapsed(),
                            streamed_chars,
                            keep_alives,
                        );
                        emit(tx, api_error(INCOMPLETE_RESPONSE)).await?;
                        return Ok(true);
                    }
                }
            }
            None => reader.next().await,
        };
        match reply {
            Ok(Some(Frame::KeepAlive)) => {
                keep_alives = keep_alives.saturating_add(1);
                emit(tx, Event::KeepAlive).await?;
            }
            Ok(Some(Frame::Data { data, .. })) if data.trim() == "[DONE]" => {
                state.finish_marker(api);
                break;
            }
            Ok(Some(Frame::Data { data, .. })) => {
                let Ok(data) = serde_json::from_str::<Value>(&data) else {
                    continue;
                };
                if let Some(message) = bounds
                    .as_ref()
                    .and_then(|_| deepseek::stream_rejection(&data))
                {
                    let message = if state.observe_chat_metadata(&data).is_ok() {
                        message
                    } else {
                        GENERAL_ERROR
                    };
                    emit(tx, api_error(message)).await?;
                    return Ok(true);
                }
                if let Some(error) = provider_error(&data, vendor) {
                    emit(tx, error).await?;
                    return Ok(true);
                }
                match state.handle(api, data) {
                    Ok(events) => {
                        let content = events.iter().any(|event| {
                            matches!(
                                event,
                                Event::Text { .. }
                                    | Event::Thinking { .. }
                                    | Event::ToolUseStart { .. }
                                    | Event::ToolUse { .. }
                            )
                        });
                        content_started |= content;
                        if bounds
                            .as_ref()
                            .is_some_and(|bounds| bounds.observer.callback.is_some())
                        {
                            keep_alives = keep_alives.saturating_add(usize::from(!content));
                            for event in &events {
                                if let Event::Text { content } | Event::Thinking { content } = event
                                {
                                    streamed_chars = streamed_chars
                                        .saturating_add(content.encode_utf16().count());
                                }
                            }
                        }
                        let failed = events
                            .iter()
                            .any(|event| matches!(event, Event::Error { .. }));
                        forward(tx, events).await?;
                        if failed {
                            return Ok(true);
                        }
                    }
                    Err(_) => {
                        emit(tx, api_error(GENERAL_ERROR)).await?;
                        return Ok(true);
                    }
                }
            }
            Ok(None) => break,
            Err(_) => {
                emit(tx, api_error(GENERAL_ERROR)).await?;
                return Ok(true);
            }
        }
    }
    match state.complete(api, true) {
        Ok(events) => forward(tx, events).await,
        Err(_) => emit(tx, api_error(GENERAL_ERROR)).await,
    }?;
    Ok(true)
}

fn error_code(error: &Value) -> Option<&str> {
    error["code"].as_str().or_else(|| error["type"].as_str())
}

fn quota_exhausted(error: &Value, vendor: Vendor) -> bool {
    if vendor == Vendor::Alibaba {
        return error["type"].as_str().or_else(|| error["code"].as_str())
            == Some("BudgetLimitExceeded");
    }
    if vendor == Vendor::Moonshot {
        return error["type"] == "exceeded_current_quota_error"
            || error["code"] == "exceeded_current_quota_error";
    }
    if vendor == Vendor::Zhipu {
        return matches!(
            error_code(error),
            Some("1113" | "1308" | "1310" | "1316" | "1317" | "1318" | "1319" | "1320" | "1321")
        ) || matches!(
            error["code"].as_u64(),
            Some(1113 | 1308 | 1310 | 1316 | 1317 | 1318 | 1319 | 1320 | 1321)
        );
    }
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

fn rate_limit_detail(
    parsed: Option<&Value>,
    raw: &[u8],
    vendor: Vendor,
) -> Option<RateLimitUpstreamError> {
    let (error_type, message) = if let Some(parsed) = parsed {
        let error = &parsed["error"];
        let numeric_code = error["code"]
            .as_u64()
            .map(|code| code.to_string())
            .or_else(|| error["code"].as_i64().map(|code| code.to_string()));
        let error_type = error["type"]
            .as_str()
            .or_else(|| error["code"].as_str())
            .or_else(|| {
                (vendor == Vendor::Xai)
                    .then(|| parsed["code"].as_str())
                    .flatten()
            })
            .map(Cow::Borrowed)
            .or_else(|| numeric_code.map(Cow::Owned));
        (
            error_type,
            error["message"]
                .as_str()
                .or_else(|| (vendor == Vendor::Xai).then(|| error.as_str()).flatten()),
        )
    } else {
        let message = std::str::from_utf8(raw).ok().map(trim_coercion_whitespace);
        (
            None,
            message.filter(|text| text.encode_utf16().count() <= 500),
        )
    };
    let error_type = error_type
        .filter(|text| !text.is_empty())
        .map(|text| SecretValue::new(text.chars().take(128).collect::<String>()));
    let message = message
        .filter(|text| !text.is_empty())
        .map(|text| SecretValue::new(text.chars().take(500).collect::<String>()));
    if error_type.is_none() && message.is_none() {
        return None;
    }
    Some(RateLimitUpstreamError {
        error_type,
        message,
    })
}

fn compat_rejection_message(status: u16, quota: bool, detail: Option<&str>) -> &'static str {
    match status {
        429 if quota => "AI service is unavailable right now. Please try again later.",
        429 => RATE_LIMITED,
        401 => "AI service configuration error.",
        400 if detail.is_some_and(compat_context_limit) => {
            "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."
        }
        400 => "AI request was invalid — check the model and request parameters.",
        503 => OVERLOADED,
        _ => GENERAL_ERROR,
    }
}

fn compat_context_limit(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    lower.contains("prompt is too long")
        || lower.contains("too many tokens")
        || lower.contains("context_length")
        || lower.contains("context length")
        || (lower.contains("token") && lower.contains("limit"))
        || (lower.contains("context") && lower.contains("length"))
}

fn rejection_message(status: u16, quota: bool, error: &Value) -> &'static str {
    match status {
        429 if quota => "AI service is unavailable right now. Please try again later.",
        429 => RATE_LIMITED,
        401 => "AI service configuration error.",
        400 if context_limit(error) => "Conversation too long for the model's context window.",
        400 => "AI request was invalid — check the model and request parameters.",
        502 | 503 => OVERLOADED,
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

fn provider_error(data: &Value, vendor: Vendor) -> Option<Event> {
    let error = match data["type"].as_str() {
        Some("response.failed") => &data["response"]["error"],
        Some("error") => data,
        _ if !data["error"].is_null() => &data["error"],
        _ => return None,
    };
    if vendor == Vendor::Xai {
        return Some(api_error(xai::stream_error_message(error)));
    }
    let message = match error_code(error) {
        Some("rate_limit_exceeded" | "rate_limit_error" | "too_many_requests") => {
            rejection_message(429, false, error)
        }
        Some("overloaded_error" | "server_overloaded" | "overloaded") => {
            rejection_message(503, false, error)
        }
        _ if context_limit(error) => rejection_message(400, false, error),
        _ => xai::stream_error_message(error),
    };
    Some(api_error(message))
}
