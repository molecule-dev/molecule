use std::collections::BTreeMap;
use std::sync::LazyLock;
use std::time::Duration;

use molecule_api::ai::{AiProvider, Chat, ChatStream, RateLimitCallback, ToolChoice};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions};
use molecule_api_http::ai_transport::{GENERAL_ERROR, OVERLOADED, RATE_LIMITED};
use regex_lite::Regex;
use serde_json::{Value, json};

use crate::{Api, Completions, OpenAi, Options, Vendor};

/// Alibaba Model Studio connection and model resolution.
pub struct AlibabaOptions {
    pub base_url: String,
    pub completions_path: String,
    pub model: String,
    pub model_map: BTreeMap<String, String>,
    pub max_tokens: u32,
    pub timeout: Duration,
}

impl Default for AlibabaOptions {
    fn default() -> Self {
        Self {
            base_url: "https://dashscope-us.aliyuncs.com/compatible-mode".to_owned(),
            completions_path: "/v1/chat/completions".to_owned(),
            model: "qwen4-max".to_owned(),
            model_map: BTreeMap::new(),
            max_tokens: 4_096,
            timeout: Duration::from_secs(300),
        }
    }
}

/// Qwen Chat Completions and official Model Studio Responses tools.
pub struct Alibaba(OpenAi);

const API_KEY: &str = "DASHSCOPE_API_KEY";

static CONTEXT_ERROR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)prompt is too long|too many tokens|token.*limit|context.*length|range of input|InvalidParameter")
        .expect("static Alibaba context matcher")
});

impl Alibaba {
    pub fn new(key: Option<&str>, options: AlibabaOptions) -> Result<Self, HttpError> {
        let completions = Completions::new(&options.completions_path, options.model_map)?;
        let config = Options {
            base_url: options.base_url,
            model: options.model,
            max_tokens: options.max_tokens,
            timeout: options.timeout,
            api: Some(Api::ChatCompletions),
            native_quota_semantics: Some(true),
        };
        let mut provider = OpenAi::for_vendor(key, config, Vendor::Alibaba)?;
        provider.completions = Some(completions);
        Ok(Self(provider))
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var(API_KEY)
            .or_else(|_| std::env::var("ALIBABA_API_KEY"))
            .ok();
        let mut options = AlibabaOptions::default();
        if let Ok(url) = std::env::var("DASHSCOPE_BASE_URL") {
            options.base_url = url;
        }
        if let Ok(path) = std::env::var("DASHSCOPE_COMPLETIONS_PATH") {
            options.completions_path = path;
        }
        Self::new(key.as_deref(), options)
    }

    /// Observe each upstream rate-limit or overload response before the retry decision is applied.
    pub fn with_rate_limit_observer(mut self, observer: RateLimitCallback) -> Self {
        self.0.rate_limit_observer = Some(observer);
        self
    }

    pub fn register_secrets(definitions: &Definitions) {
        let mut definition = Definition::required(
            API_KEY,
            "Alibaba DashScope API key — Create an API key in Alibaba Cloud Model Studio (DashScope).",
        );
        definition.help_url =
            Some("https://www.alibabacloud.com/help/en/model-studio/get-api-key".to_owned());
        definition.example = Some("sk-...".to_owned());
        definitions.register(definition);
    }
}

impl AiProvider for Alibaba {
    fn name(&self) -> &str {
        "alibaba"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.0.chat(params)
    }
}

pub(crate) fn is_official_host(host: &str) -> bool {
    matches!(
        host,
        "dashscope.aliyuncs.com"
            | "cn-hongkong.dashscope.aliyuncs.com"
            | "dashscope-intl.aliyuncs.com"
    ) || host.ends_with(".maas.aliyuncs.com")
}

pub(crate) fn rejection_message(status: u16, quota: bool, detail: Option<&str>) -> &'static str {
    match status {
        429 if quota => "AI service is unavailable right now. Please try again later.",
        429 => RATE_LIMITED,
        401 => "AI service configuration error.",
        400 if detail.is_some_and(|value| CONTEXT_ERROR.is_match(value)) => {
            "Input too long for model context window."
        }
        400 => "AI request was invalid — check the model and request parameters.",
        503 => OVERLOADED,
        _ => GENERAL_ERROR,
    }
}

pub(crate) fn configure_chat(body: &mut Value, params: &Chat) {
    let body = body.as_object_mut().expect("chat request is an object");
    body.remove("reasoning_effort");
    if let Some(thinking) = &params.thinking {
        body.remove("temperature");
        body.insert("enable_thinking".to_owned(), true.into());
        body.insert("thinking_budget".to_owned(), thinking.budget_tokens.into());
    } else if !params.tools.is_empty() && !matches!(params.tool_choice, ToolChoice::Auto) {
        body.insert("enable_thinking".to_owned(), false.into());
        body.insert(
            "chat_template_kwargs".to_owned(),
            json!({"enable_thinking":false}),
        );
    }
}

#[cfg(test)]
mod tests {
    use std::{path::Path, process::Command};

    use axum::{Json, Router, extract::State, routing::post};
    use futures_util::StreamExt;
    use molecule_api::ai::{Block, Content, Event, Message, Role, ServerTool};
    use serde_json::Map;
    use tokio::{net::TcpListener, sync::mpsc};

    use super::*;

    async fn respond(
        State(sender): State<mpsc::UnboundedSender<Value>>,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        sender.send(body).unwrap();
        Json(json!({
            "id":"rust-alibaba-response",
            "output":[
                {"id":"rust-search","type":"web_search_call","status":"completed"},
                {"type":"function_call","call_id":"rust-lookup","name":"lookup","arguments":"{}"}
            ],
            "tool_usage":{"web_search":{"num_requests":3}},
            "usage":{"input_tokens":20,"output_tokens":6,"x_tools":{"web_search":{"count":2}},"input_tokens_details":{"cached_tokens":5,"cache_write_tokens":3},"output_tokens_details":{"reasoning_tokens":2}}
        }))
    }

    #[tokio::test]
    async fn alibaba_responses_preserves_search_and_meters_authoritative_usage() {
        verify_responses(false).await;
    }

    #[tokio::test]
    #[ignore = "requires the exact published Alibaba provider for two fixture Responses calls"]
    async fn alibaba_responses_matches_published_usage_and_replay() {
        verify_responses(true).await;
    }

    async fn verify_responses(compare_published: bool) {
        let (sender, mut observed) = mpsc::unbounded_channel();
        let router = Router::new()
            .route("/compatible-mode/v1/responses", post(respond))
            .with_state(sender);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}/compatible-mode", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut provider = Alibaba::new(
            Some("rust-alibaba-fixture"),
            AlibabaOptions {
                base_url: base_url.clone(),
                ..AlibabaOptions::default()
            },
        )
        .unwrap();
        provider.0.official = true;
        let search = ServerTool {
            kind: "web_search".to_owned(),
            name: "search".to_owned(),
            options: Map::new(),
        };
        let request = Chat {
            model: Some("qwen4-max".to_owned()),
            system: Some("rust system prompt".to_owned()),
            end_user_id: Some("rust-alibaba-user".to_owned()),
            stream: false,
            server_tools: vec![search],
            ..Chat::default()
        };
        let output = provider
            .chat(request.clone())
            .map(|event| event.unwrap())
            .collect::<Vec<_>>()
            .await;
        let first = observed.try_recv().unwrap();
        assert_eq!(first["instructions"], "rust system prompt");
        assert_eq!(first["tools"], json!([{"type":"web_search"}]));
        assert_eq!(first["store"], false);
        assert_eq!(first["user"], "rust-alibaba-user");
        assert!(
            matches!(output.last(), Some(Event::Done {usage,..}) if usage.web_search_requests == Some(3) && usage.input_tokens == 12 && usage.output_tokens == 6 && usage.cache_read_input_tokens == Some(5) && usage.cache_creation_input_tokens == Some(3))
        );
        let signature = output
            .iter()
            .find_map(|event| match event {
                Event::ToolUse { signature, .. } => signature.clone(),
                _ => None,
            })
            .unwrap();
        let replay = Chat {
            messages: vec![Message {
                role: Role::Assistant,
                reasoning: None,
                content: Content::Blocks(vec![Block::ToolUse {
                    id: "rust-lookup".to_owned(),
                    name: "lookup".to_owned(),
                    input: json!({}),
                    signature: Some(signature),
                }]),
            }],
            ..request
        };
        let replay_events = provider
            .chat(replay)
            .map(|event| event.unwrap())
            .collect::<Vec<_>>()
            .await;
        assert!(matches!(replay_events.last(), Some(Event::Done { .. })));
        let second = observed.try_recv().unwrap();
        assert_eq!(second["input"][0]["id"], "rust-search");
        assert_eq!(second["input"][1]["type"], "function_call");
        if compare_published {
            let module = std::env::var_os("MOLECULE_TEST_ALIBABA_JS_MODULE").unwrap();
            let fixture =
                Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/alibaba-responses-reference.mjs");
            let published = tokio::task::spawn_blocking(move || {
                Command::new("node")
                    .env_clear()
                    .env("PATH", std::env::var_os("PATH").unwrap())
                    .arg(fixture)
                    .arg(module)
                    .arg(base_url)
                    .output()
            })
            .await
            .unwrap()
            .unwrap();
            assert!(
                published.status.success(),
                "published Alibaba Responses fixture failed"
            );
            let published: Value = serde_json::from_slice(&published.stdout).unwrap();
            let snapshot = |events: Vec<Event>| {
                events
                    .into_iter()
                    .filter_map(|event| match event {
                        Event::ToolUse { .. } => Some(json!(event)),
                        Event::Done { usage, .. } => Some(json!({"type": "done", "usage": usage})),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
            };
            assert_eq!(published["first"], json!(snapshot(output)));
            assert_eq!(published["replay"], json!(snapshot(replay_events)));
            assert_eq!(observed.try_recv().unwrap(), first);
            assert_eq!(observed.try_recv().unwrap(), second);
            assert!(observed.try_recv().is_err());
        }
        server.abort();
    }
}
