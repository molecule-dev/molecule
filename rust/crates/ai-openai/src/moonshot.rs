use std::collections::BTreeMap;
use std::time::Duration;

use molecule_api::ai::{AiProvider, Chat, ChatStream, RateLimitCallback};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions};
use serde_json::{Value, json};

use crate::{Api, Completions, OpenAi, Options, Vendor};

/// Kimi model routing, endpoint configuration, and bounded rate-limit retries.
pub struct MoonshotOptions {
    pub base_url: String,
    pub completions_path: String,
    pub model: String,
    pub model_map: BTreeMap<String, String>,
    pub max_tokens: u32,
    pub timeout: Duration,
    pub rate_limit_retries: u8,
}

impl Default for MoonshotOptions {
    fn default() -> Self {
        Self {
            base_url: "https://api.moonshot.ai".to_owned(),
            completions_path: "/v1/chat/completions".to_owned(),
            model: "kimi-k3.1-pro-highspeed".to_owned(),
            model_map: BTreeMap::new(),
            max_tokens: 4_096,
            timeout: Duration::from_secs(900),
            rate_limit_retries: 3,
        }
    }
}

/// Moonshot Kimi Chat Completions and official-host Responses tools.
pub struct Moonshot(OpenAi);

impl Moonshot {
    pub fn new(key: Option<&str>, options: MoonshotOptions) -> Result<Self, HttpError> {
        let completions = Completions::new(&options.completions_path, options.model_map)?;
        let config = Options {
            base_url: options.base_url,
            model: options.model,
            max_tokens: options.max_tokens,
            timeout: options.timeout,
            api: Some(Api::ChatCompletions),
            native_quota_semantics: Some(true),
        };
        let mut provider = OpenAi::for_vendor(key, config, Vendor::Moonshot)?;
        provider.completions = Some(completions);
        provider.max_retries = u64::from(options.rate_limit_retries);
        Ok(Self(provider))
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var("MOONSHOT_API_KEY").ok();
        let mut options = MoonshotOptions::default();
        if let Ok(url) = std::env::var("MOONSHOT_BASE_URL") {
            options.base_url = url;
        }
        if let Ok(path) = std::env::var("MOONSHOT_COMPLETIONS_PATH") {
            options.completions_path = path;
        }
        Self::new(key.as_deref(), options)
    }

    /// Retry transient HTTP 429/503 responses (including exhausted balance) until caller cancellation.
    pub fn retry_until_cancelled(mut self, enabled: bool) -> Self {
        self.0.retry_until_cancelled = enabled;
        self
    }

    /// Observe each upstream rate-limit or overload response before the retry decision is applied.
    pub fn with_rate_limit_observer(mut self, observer: RateLimitCallback) -> Self {
        self.0.rate_limit_observer = Some(observer);
        self
    }

    /// Register Moonshot's required API key definition with the application secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        let mut definition = Definition::required(
            "MOONSHOT_API_KEY",
            "Moonshot API key — Create an API key in the Moonshot AI console.",
        );
        definition.help_url = Some("https://platform.moonshot.ai/console/api-keys".to_owned());
        definition.example = Some("sk-...".to_owned());
        definitions.register(definition);
    }
}

impl AiProvider for Moonshot {
    fn name(&self) -> &str {
        "moonshot"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.0.chat(params)
    }
}

pub(crate) fn configure_chat(body: &mut Value, model: &str, params: &Chat) {
    let body = body.as_object_mut().expect("chat request is an object");
    body.remove("thinking");
    body.remove("reasoning_effort");
    if model.starts_with("kimi-k3") {
        if let Some(effort) = model_effort(params) {
            body.insert("reasoning_effort".to_owned(), effort.into());
        }
        return;
    }
    if model.starts_with("kimi-k2.7-code") {
        // This model family keeps thinking enabled without accepting an effort hint.
        return;
    }
    if let Some(thinking) = &params.thinking {
        let effort = thinking
            .effort
            .as_deref()
            .filter(|value| !value.is_empty())
            .unwrap_or(if thinking.budget_tokens >= 8_000 {
                "high"
            } else {
                "low"
            });
        body.insert("reasoning_effort".to_owned(), effort.into());
    } else {
        let default = std::env::var("KIMI_REASONING_EFFORT")
            .unwrap_or_default()
            .to_ascii_lowercase();
        if matches!(default.as_str(), "minimal" | "low" | "medium" | "high") {
            body.insert("reasoning_effort".to_owned(), default.into());
        } else {
            body.insert("thinking".to_owned(), json!({"type":"disabled"}));
        }
    }
}

pub(crate) fn model_effort(params: &Chat) -> Option<&str> {
    params
        .thinking
        .as_ref()
        .and_then(|value| value.effort.as_deref())
        .filter(|value| matches!(*value, "low" | "high" | "max"))
}

#[cfg(test)]
mod tests {
    use axum::{Json, Router, extract::State, routing::post};
    use futures_util::StreamExt;
    use molecule_api::ai::{
        Block, Content, Event, Message, Role, ServerTool, Thinking, ToolChoice,
    };
    use serde_json::{Map, Value};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;

    use super::*;

    async fn respond(
        State(outgoing): State<mpsc::UnboundedSender<Value>>,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        outgoing.send(body).unwrap();
        Json(json!({
            "id":"rust-response",
            "output":[
                {"type":"reasoning","summary":[{"type":"summary_text","text":"rust reasoning"}]},
                {"type":"web_search_call","id":"rust-search"},
                {"type":"function_call","call_id":"rust-lookup","name":"lookup","arguments":"{}"}
            ],
            "usage":{"input_tokens":20,"output_tokens":6,"input_tokens_details":{"cached_tokens":5,"cache_write_tokens":3},"output_tokens_details":{"reasoning_tokens":2}}
        }))
    }

    #[tokio::test]
    async fn moonshot_official_responses_replays_reasoning_and_meters_searches() {
        let (sender, mut outgoing) = mpsc::unbounded_channel();
        let app = Router::new()
            .route("/v1/responses", post(respond))
            .with_state(sender);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut provider = Moonshot::new(
            Some("rust-kimi-fixture"),
            MoonshotOptions {
                base_url,
                model_map: BTreeMap::from([("rust-model".to_owned(), "rust-upstream".to_owned())]),
                ..MoonshotOptions::default()
            },
        )
        .unwrap();
        provider.0.official = true;
        let input = |history| Chat {
            model: Some("rust-model".to_owned()),
            messages: history,
            stream: false,
            system: Some("rust instructions".to_owned()),
            thinking: Some(Thinking {
                budget_tokens: 4_000,
                effort: Some("low".to_owned()),
            }),
            server_tools: vec![ServerTool {
                kind: "web_search".to_owned(),
                name: "search".to_owned(),
                options: Map::new(),
            }],
            end_user_id: Some("rust-moonshot-user".to_owned()),
            tool_choice: ToolChoice::Required,
            ..Chat::default()
        };
        let result = provider
            .chat(input(Vec::new()))
            .map(|item| item.unwrap())
            .collect::<Vec<_>>()
            .await;
        let signature = result
            .iter()
            .find_map(|event| match event {
                Event::ToolUse { signature, .. } => signature.clone(),
                _ => None,
            })
            .unwrap();
        assert!(signature.starts_with("moonshot-responses-items:v1:"));
        assert!(
            matches!(result.last(), Some(Event::Done {usage, ..}) if usage.web_search_requests == Some(1) && usage.input_tokens == 12 && usage.cache_read_input_tokens == Some(5) && usage.cache_creation_input_tokens == Some(3) && usage.reasoning_output_tokens == Some(2))
        );
        let body = outgoing.try_recv().unwrap();
        assert_eq!(body["model"], "rust-upstream");
        assert_eq!(body["safety_identifier"], "rust-moonshot-user");
        assert_eq!(body["instructions"], "rust instructions");
        assert_eq!(body["reasoning"]["effort"], "low");
        assert_eq!(body["store"], false);
        assert!(body.get("tool_choice").is_none());

        let assistant = Message {
            role: Role::Assistant,
            reasoning: None,
            content: Content::Blocks(vec![Block::ToolUse {
                id: "rust-lookup".to_owned(),
                name: "lookup".to_owned(),
                input: json!({}),
                signature: Some(signature),
            }]),
        };
        provider
            .chat(input(vec![assistant]))
            .for_each(|item| async {
                item.unwrap();
            })
            .await;
        let replay = outgoing.try_recv().unwrap();
        assert_eq!(replay["input"][0]["type"], "reasoning");
        assert_eq!(replay["input"][1]["type"], "web_search_call");
        assert_eq!(replay["input"][2]["call_id"], "rust-lookup");
        server.abort();
    }
}
