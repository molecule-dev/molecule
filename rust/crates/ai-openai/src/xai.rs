use std::{borrow::Cow, fmt, sync::LazyLock, time::Duration};

use molecule_api::ai::{AiProvider, Chat, ChatStream, RateLimitCallback};
use molecule_api::http::HttpError;
use molecule_api::secrets::ConfigNotConfigured;
use molecule_api_http::ai_transport::{
    GENERAL_ERROR, OVERLOADED, RATE_LIMITED, api_error, chat_stream, emit,
};
use regex_lite::Regex;
use serde_json::Value;

use crate::{OpenAi, Options, Vendor};

const API_KEY: &str = "XAI_API_KEY";
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(300);

static CONTEXT_ERROR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)prompt is too long|too many tokens|token.*limit|context.*length")
        .expect("static xAI context matcher")
});
static IMAGE_ERROR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)invalid_image|image dimensions|image.*too small")
        .expect("static xAI image matcher")
});
static STREAM_OVERLOAD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)overload|capacity|503|529").expect("static xAI overload matcher")
});
static STREAM_LIMIT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)rate.?limit|429|quota").expect("static xAI rate limit matcher")
});

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum XaiConfigError {
    MissingCredential(ConfigNotConfigured),
    Transport(HttpError),
}

impl fmt::Display for XaiConfigError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingCredential(error) => error.fmt(formatter),
            Self::Transport(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for XaiConfigError {}

/// xAI transport configuration. The official host enables Responses for server tools.
pub struct XaiOptions {
    pub base_url: String,
    pub model: String,
    pub max_tokens: u32,
    pub timeout: Duration,
}

impl Default for XaiOptions {
    fn default() -> Self {
        Self {
            base_url: "https://api.x.ai".to_owned(),
            model: "grok-4.7".to_owned(),
            max_tokens: 4_096,
            timeout: DEFAULT_TIMEOUT,
        }
    }
}

/// xAI Grok Chat Completions and Responses provider.
pub struct Xai(Result<OpenAi, ConfigNotConfigured>);

impl Xai {
    pub fn new(key: Option<&str>, options: XaiOptions) -> Result<Self, XaiConfigError> {
        let key = key.filter(|value| !value.is_empty()).ok_or_else(|| {
            XaiConfigError::MissingCredential(ConfigNotConfigured::new(API_KEY, Some("xAI Grok")))
        })?;
        let options = Options {
            base_url: options.base_url,
            model: options.model,
            max_tokens: options.max_tokens,
            timeout: options.timeout,
            api: None,
            native_quota_semantics: Some(false),
        };
        OpenAi::for_vendor(Some(key), options, Vendor::Xai)
            .map(|provider| Self(Ok(provider)))
            .map_err(XaiConfigError::Transport)
    }

    /// Resolve the xAI API key and an optional compatible endpoint.
    pub fn from_env() -> Result<Self, XaiConfigError> {
        let key = std::env::var(API_KEY).ok();
        let mut options = XaiOptions::default();
        if let Ok(url) = std::env::var("XAI_BASE_URL") {
            options.base_url = url;
        }
        Self::new(key.as_deref(), options)
    }

    /// Register an optional provider during startup and report a missing key when chat is used.
    /// Invalid options for a configured provider still fail during registration.
    pub fn from_optional_env() -> Result<Self, XaiConfigError> {
        Self::optional(Self::from_env())
    }

    fn optional(provider: Result<Self, XaiConfigError>) -> Result<Self, XaiConfigError> {
        match provider {
            Err(XaiConfigError::MissingCredential(error)) => Ok(Self(Err(error))),
            result => result,
        }
    }

    /// Observe vendor rejections, including the final attempt, without changing retry policy.
    pub fn with_rate_limit_observer(mut self, observer: RateLimitCallback) -> Self {
        if let Ok(provider) = &mut self.0 {
            provider.rate_limit_observer = Some(observer);
        }
        self
    }
}

pub(crate) fn diagnostic<'a>(data: &'a Value, raw: Option<&'a str>) -> Option<Cow<'a, str>> {
    let error = &data["error"];
    if let Some(message) = error.as_str().filter(|message| !message.is_empty()) {
        return Some(
            match data["code"].as_str().filter(|code| !code.is_empty()) {
                Some(code) => Cow::Owned(format!("{code}: {message}")),
                None => Cow::Borrowed(message),
            },
        );
    }
    error["message"]
        .as_str()
        .filter(|text| !text.is_empty())
        .or(raw)
        .map(Cow::Borrowed)
}

pub(crate) fn rejection_message(status: u16, detail: Option<&str>) -> &'static str {
    match status {
        429 => RATE_LIMITED,
        401 => "AI service configuration error.",
        400 if detail.is_some_and(|text| CONTEXT_ERROR.is_match(text)) => {
            "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."
        }
        400 if detail.is_some_and(|text| IMAGE_ERROR.is_match(text)) => {
            "An attached image was rejected by the AI provider (too small or invalid). Remove or replace the attachment and try again."
        }
        400 => "AI request was invalid — check the model and request parameters.",
        503 => OVERLOADED,
        _ => GENERAL_ERROR,
    }
}

pub(crate) fn stream_error_message(error: &Value) -> &'static str {
    let error = error
        .get("error")
        .filter(|payload| payload.is_object())
        .unwrap_or(error);
    let code = error
        .get("code")
        .filter(|value| !value.is_null())
        .unwrap_or(&error["type"]);
    let code = match code {
        Value::String(code) => Cow::Borrowed(code.as_str()),
        Value::Number(code) => Cow::Owned(code.to_string()),
        _ => Cow::Borrowed(""),
    };
    let message = error["message"]
        .as_str()
        .or_else(|| error.as_str())
        .unwrap_or_default();
    let detail = format!("{code} {message}");
    if STREAM_OVERLOAD.is_match(&detail) {
        OVERLOADED
    } else if STREAM_LIMIT.is_match(&detail) {
        RATE_LIMITED
    } else {
        GENERAL_ERROR
    }
}

impl AiProvider for Xai {
    fn name(&self) -> &str {
        "xai"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        match &self.0 {
            Ok(provider) => provider.chat(params),
            Err(error) => {
                let error = *error;
                chat_stream(params, DEFAULT_TIMEOUT, move |_, sender| async move {
                    emit(&sender, api_error(&error.to_string())).await
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use futures_util::StreamExt;
    use molecule_api::ai::{Content, Event, Message, Role, ServerTool};
    use serde_json::{Map, json};

    use super::*;
    use crate::{Api, request, wire};

    #[tokio::test]
    async fn optional_xai_reports_only_a_local_configuration_error_when_used() {
        for missing in [None, Some("")] {
            let provider = Xai::optional(Xai::new(missing, XaiOptions::default())).unwrap();
            assert_eq!(provider.name(), "xai");
            let mut events = provider.chat(Chat::default());
            assert!(matches!(
                events.next().await,
                Some(Ok(Event::Error { message, error_key: Some(key) }))
                    if message == "XAI_API_KEY is not set — xAI Grok is disabled."
                        && key == "ai.error.apiError"
            ));
            assert!(events.next().await.is_none());
        }
        assert!(matches!(
            Xai::optional(Xai::new(
                Some("rust-configured-fixture"),
                XaiOptions {
                    base_url: "invalid endpoint".into(),
                    ..XaiOptions::default()
                }
            )),
            Err(XaiConfigError::Transport(HttpError::InvalidConfiguration))
        ));
    }

    #[test]
    fn xai_uses_native_responses_for_server_tools_and_reports_search_usage() {
        let provider = Xai::new(Some("rust-xai-fixture"), XaiOptions::default()).unwrap();
        let mut chat = Chat {
            messages: vec![Message {
                role: Role::User,
                content: Content::Text("rust-fixture".to_owned()),
                reasoning: None,
            }],
            end_user_id: Some("rust-user".to_owned()),
            system: Some("rust-system".to_owned()),
            ..Chat::default()
        };
        assert_eq!(
            provider.0.as_ref().unwrap().api_for(&chat),
            Api::ChatCompletions
        );
        chat.server_tools.push(ServerTool {
            kind: "web_search".to_owned(),
            name: "rust-search".to_owned(),
            options: Map::new(),
        });
        assert_eq!(provider.0.as_ref().unwrap().api_for(&chat), Api::Responses);
        let custom = Xai::new(
            Some("rust-custom-xai-fixture"),
            XaiOptions {
                base_url: "http://127.0.0.1:1".to_owned(),
                ..XaiOptions::default()
            },
        )
        .unwrap();
        assert_eq!(
            custom.0.as_ref().unwrap().api_for(&chat),
            Api::ChatCompletions
        );
        for missing in [None, Some("")] {
            let invalid = Xai::new(missing, XaiOptions::default());
            assert!(
                matches!(invalid, Err(XaiConfigError::MissingCredential(error)) if error.to_string().contains(API_KEY))
            );
        }

        let body = request::body(&mut chat, "rust-xai", 64, Api::Responses, Vendor::Xai);
        assert_eq!(body["user"], "rust-user");
        assert_eq!(body["instructions"], "rust-system");
        assert_eq!(body["input"][0]["role"], "user");
        assert_eq!(body["store"], false);
        assert_eq!(body["tools"], json!([{"type":"web_search"}]));
        assert!(body.get("include").is_none());

        let mut state = wire::State::new(
            "rust-xai".to_owned(),
            "rust-request".to_owned(),
            Some("rust-user".to_owned()),
            "https://api.x.ai/v1/responses".to_owned(),
            Vendor::Xai,
        );
        let events = state.handle(Api::Responses, json!({"type":"response.output_item.added","item":{"id":"rust-search","type":"web_search_call"}})).unwrap();
        assert!(
            matches!(&events[0], Event::Usage { usage } if usage.web_search_requests == Some(1))
        );
        state.handle(Api::Responses, json!({"type":"response.output_item.done","item":{"type":"reasoning","encrypted_content":"rust-private"}})).unwrap();
        let events = state.handle(Api::Responses, json!({"type":"response.output_item.done","item":{"type":"function_call","call_id":"rust-call","name":"rust_tool","arguments":"{}"}})).unwrap();
        assert!(
            matches!(&events[0], Event::ToolUse{signature:Some(signature), ..} if signature.starts_with("xai-responses-items:v1:"))
        );
        state.handle(Api::Responses, json!({"type":"response.completed","response":{"id":"rust-response","model":"rust-xai","user":"rust-user","usage":{"input_tokens":20,"output_tokens":9,"input_tokens_details":{"cached_tokens":5},"output_tokens_details":{"reasoning_tokens":3},"server_side_tool_usage_details":{"web_search_calls":2},"num_server_side_tools_used":10}}})).unwrap();
        let events = state.complete(Api::Responses, true).unwrap();
        assert!(
            matches!(&events[0], Event::Done{usage, ..} if usage.input_tokens == 15 && usage.output_tokens == 9 && usage.web_search_requests == Some(2))
        );
    }

    #[tokio::test]
    async fn xai_responses_stub_emits_reasoning_summary_and_replays_tool_items() {
        use axum::{Json, Router, extract::State, response::IntoResponse, routing::post};
        use molecule_api::ai::Block;
        use tokio::{net::TcpListener, sync::mpsc};

        let (tx, mut observed) = mpsc::unbounded_channel();
        let router = Router::new()
            .route(
                "/v1/responses",
                post(
                    move |State(tx): State<mpsc::UnboundedSender<Value>>, Json(body): Json<Value>| async move {
                        tx.send(body.clone()).unwrap();
                        Json(json!({
                            "id": "xai-resp-1",
                            "model": "grok-4.7",
                            "user": body["user"],
                            "output": [
                                {"type": "reasoning", "encrypted_content": "enc-1", "summary": [{"text": "  weighed facts  "}]},
                                {"type": "web_search_call", "id": "ws-1", "status": "completed"},
                                {"type": "function_call", "call_id": "fc-1", "name": "lookup", "arguments": "{\"q\":\"rust\"}"},
                                {"type": "message", "content": [{"type": "output_text", "text": "done"}]}
                            ],
                            "usage": {
                                "input_tokens": 30,
                                "output_tokens": 11,
                                "input_tokens_details": {"cached_tokens": 5},
                                "output_tokens_details": {"reasoning_tokens": 4},
                                "server_side_tool_usage_details": {"web_search_calls": 1}
                            }
                        }))
                        .into_response()
                    },
                ),
            )
            .with_state(tx);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

        let mut provider = Xai::new(
            Some("rust-xai-fixture"),
            XaiOptions {
                base_url,
                ..XaiOptions::default()
            },
        )
        .unwrap();
        provider.0.as_mut().unwrap().official = true;

        let req = Chat {
            stream: false,
            end_user_id: Some("rust-user".into()),
            server_tools: vec![ServerTool {
                kind: "web_search".into(),
                name: "search".into(),
                options: Map::new(),
            }],
            ..Chat::default()
        };
        let events = provider
            .chat(req.clone())
            .map(Result::unwrap)
            .collect::<Vec<_>>()
            .await;
        assert!(
            events
                .iter()
                .any(|e| matches!(e, Event::Thinking { content } if content == "weighed facts"))
        );
        let sig = events
            .iter()
            .find_map(|e| match e {
                Event::ToolUse { signature, .. } => signature.clone(),
                _ => None,
            })
            .unwrap();
        assert!(sig.starts_with("xai-responses-items:v1:"));
        assert!(matches!(
            events.last(),
            Some(Event::Done { usage, .. })
                if usage.input_tokens == 25
                    && usage.output_tokens == 11
                    && usage.reasoning_output_tokens == Some(4)
                    && usage.web_search_requests == Some(1)
        ));
        let _ = observed.try_recv().unwrap();

        let _ = provider
            .chat(Chat {
                messages: vec![Message {
                    role: Role::Assistant,
                    reasoning: None,
                    content: Content::Blocks(vec![Block::ToolUse {
                        id: "fc-1".into(),
                        name: "lookup".into(),
                        input: json!({"q": "rust"}),
                        signature: Some(sig),
                    }]),
                }],
                ..req
            })
            .collect::<Vec<_>>()
            .await;
        let replay = observed.try_recv().unwrap();
        assert_eq!(replay["input"][0]["type"], "reasoning");
        assert_eq!(replay["input"][1]["type"], "web_search_call");
        assert_eq!(replay["input"][2]["type"], "function_call");
        server.abort();
    }
}
