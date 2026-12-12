use std::collections::BTreeMap;
use std::time::Duration;

use molecule_api::ai::{AiProvider, Block, Chat, ChatStream, Content, RateLimitCallback};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions};
use serde_json::{Value, json};

use crate::{Api, Completions, OpenAi, Options, Vendor};

/// MiniMax connection, model routing, and request deadline.
pub struct MiniMaxOptions {
    pub base_url: String,
    pub completions_path: String,
    pub model: String,
    pub model_map: BTreeMap<String, String>,
    pub max_tokens: u32,
    pub timeout: Duration,
}

impl Default for MiniMaxOptions {
    fn default() -> Self {
        Self {
            base_url: "https://api.minimax.io".to_owned(),
            completions_path: "/v1/chat/completions".to_owned(),
            model: "minimax-m4".to_owned(),
            model_map: BTreeMap::new(),
            max_tokens: 4_096,
            timeout: Duration::from_secs(300),
        }
    }
}

/// Native MiniMax M-series chat and official Responses endpoints.
pub struct MiniMax(OpenAi);

impl MiniMax {
    pub fn new(key: Option<&str>, options: MiniMaxOptions) -> Result<Self, HttpError> {
        model_line(&options.model)?;
        let completions = Completions::new(&options.completions_path, options.model_map)?;
        let config = Options {
            base_url: options.base_url,
            model: options.model,
            max_tokens: options.max_tokens,
            timeout: options.timeout,
            api: Some(Api::ChatCompletions),
            native_quota_semantics: Some(false),
        };
        let mut provider = OpenAi::for_vendor(key, config, Vendor::MiniMax)?;
        provider.completions = Some(completions);
        Ok(Self(provider))
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var("MINIMAX_API_KEY").ok();
        let mut options = MiniMaxOptions::default();
        if let Ok(url) = std::env::var("MINIMAX_BASE_URL") {
            options.base_url = url;
        }
        if let Ok(path) = std::env::var("MINIMAX_COMPLETIONS_PATH") {
            options.completions_path = path;
        }
        Self::new(key.as_deref(), options)
    }

    /// Observe each upstream rate-limit or overload response before the retry decision is applied.
    pub fn with_rate_limit_observer(mut self, observer: RateLimitCallback) -> Self {
        self.0.rate_limit_observer = Some(observer);
        self
    }

    /// Register MiniMax's required API key definition with the application secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        let mut definition = Definition::required(
            "MINIMAX_API_KEY",
            "MiniMax API key — Create an interface key in the MiniMax platform user center.",
        );
        definition.help_url = Some("https://platform.minimax.io/".to_owned());
        definitions.register(definition);
    }
}

impl AiProvider for MiniMax {
    fn name(&self) -> &str {
        "minimax"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.0.chat(params)
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub(crate) enum ModelLine {
    Legacy,
    Adaptive,
    Effort,
}

pub(crate) fn model_line(model: &str) -> Result<ModelLine, HttpError> {
    let model = model.to_ascii_lowercase();
    if model.starts_with("minimax-m4") || model.starts_with("minimax-m3.1") {
        Ok(ModelLine::Effort)
    } else if model.starts_with("minimax-m3") {
        Ok(ModelLine::Adaptive)
    } else if model.starts_with("minimax-m2")
        || !model
            .strip_prefix("minimax-m")
            .and_then(|line| line.as_bytes().first())
            .is_some_and(u8::is_ascii_digit)
    {
        Ok(ModelLine::Legacy)
    } else {
        Err(HttpError::InvalidRequest)
    }
}

pub(crate) fn retain_legacy_content(params: &mut Chat) {
    for message in &mut params.messages {
        if let Content::Blocks(blocks) = &mut message.content {
            blocks.retain(|block| !matches!(block, Block::Image { .. }));
        }
    }
}

pub(crate) fn configure_chat(body: &mut Value, line: ModelLine, params: &Chat) {
    let body = body.as_object_mut().expect("chat request is an object");
    body.remove("reasoning_effort");
    body.insert("reasoning_split".to_owned(), true.into());
    if params.thinking.is_some() {
        body.remove("temperature");
    }
    match line {
        ModelLine::Legacy => {
            body.remove("thinking");
        }
        ModelLine::Adaptive if params.thinking.is_none() => {
            body.insert("thinking".to_owned(), json!({"type":"disabled"}));
            body.insert(
                "chat_template_kwargs".to_owned(),
                json!({"enable_thinking":false}),
            );
        }
        ModelLine::Adaptive | ModelLine::Effort => {
            body.insert("thinking".to_owned(), json!({"type":"adaptive"}));
            if line == ModelLine::Effort
                && let Some(effort) = params
                    .thinking
                    .as_ref()
                    .and_then(|value| value.effort.as_deref())
            {
                body.insert("reasoning_effort".to_owned(), effort.into());
            }
        }
    }
}

pub(crate) fn configure_responses(body: &mut Value, request_id: &str) {
    let mut metadata = body["metadata"].as_object().cloned().unwrap_or_default();
    metadata.insert("mol_request_id".to_owned(), request_id.into());
    body["metadata"] = Value::Object(metadata);
}

#[cfg(test)]
mod tests {
    use axum::{Json, Router, extract::State, response::IntoResponse, routing::post};
    use futures_util::StreamExt;
    use molecule_api::ai::{Event, ServerTool};
    use serde_json::Map;
    use tokio::{net::TcpListener, sync::mpsc};

    use super::*;

    async fn respond(
        State(sender): State<mpsc::UnboundedSender<Value>>,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        sender.send(body.clone()).unwrap();
        let echoed = if body["user"] == "rust-mismatch" {
            json!({"mol_request_id":"rust-foreign"})
        } else {
            body["metadata"].clone()
        };
        Json(json!({
            "id":"rust-minimax-response",
            "metadata":echoed,
            "output":[{"id":"rust-search","type":"web_search_call","status":"completed"},{"type":"message","content":[{"type":"output_text","text":"rust answer"}]}],
            "usage":{"input_tokens":20,"output_tokens":6,"input_tokens_details":{"cached_tokens":5}}
        }))
    }

    #[tokio::test]
    async fn minimax_responses_validates_request_metadata_and_counts_searches() {
        let (sender, mut observed) = mpsc::unbounded_channel();
        let router = Router::new()
            .route("/v1/responses", post(respond))
            .with_state(sender);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut provider = MiniMax::new(
            Some("rust-minimax-fixture"),
            MiniMaxOptions {
                base_url,
                ..MiniMaxOptions::default()
            },
        )
        .unwrap();
        provider.0.official = true;
        let request = Chat {
            request_id: Some("rust-minimax-request".to_owned()),
            stream: false,
            server_tools: vec![ServerTool {
                kind: "web_search".to_owned(),
                name: "search".to_owned(),
                options: Map::new(),
            }],
            extra_body: Map::from_iter([(
                "metadata".to_owned(),
                json!({"feature":"rust-fixture","mol_request_id":"rust-overridden"}),
            )]),
            ..Chat::default()
        };
        let success = provider
            .chat(request.clone())
            .map(|event| event.unwrap())
            .collect::<Vec<_>>()
            .await;
        let body = observed.try_recv().unwrap();
        assert_eq!(
            body["metadata"],
            json!({"feature":"rust-fixture","mol_request_id":"rust-minimax-request"})
        );
        assert_eq!(body["tools"], json!([{"type":"web_search"}]));
        assert!(
            matches!(success.last(), Some(Event::Done {usage,..}) if usage.web_search_requests == Some(1) && usage.input_tokens == 15)
        );
        let mismatch = provider
            .chat(Chat {
                end_user_id: Some("rust-mismatch".to_owned()),
                ..request
            })
            .map(|event| event.unwrap())
            .collect::<Vec<_>>()
            .await;
        assert!(matches!(mismatch.as_slice(), [Event::Error { .. }]));
        server.abort();
    }

    #[tokio::test]
    async fn minimax_responses_omits_temperature_and_emits_reasoning_text() {
        let (sender, mut observed) = mpsc::unbounded_channel();
        let router = Router::new()
            .route(
                "/v1/responses",
                post(
                    move |State(tx): State<mpsc::UnboundedSender<Value>>, Json(body): Json<Value>| async move {
                        tx.send(body.clone()).unwrap();
                        if body["stream"] == true {
                            return (
                                [(http::header::CONTENT_TYPE, "text/event-stream")],
                                concat!(
                                    "data: {\"type\":\"response.reasoning_text.delta\",\"delta\":\"step 1\"}\n\n",
                                    "data: {\"type\":\"response.output_text.delta\",\"delta\":\"final\"}\n\n",
                                    "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"r1\",\"usage\":{\"input_tokens\":10,\"output_tokens\":4}}}\n\n",
                                ),
                            )
                                .into_response();
                        }
                        Json(json!({
                            "id": "r2",
                            "output": [
                                {"type": "reasoning", "content": [{"type": "reasoning_text", "text": "nonstream thought"}]},
                                {"type": "message", "content": [{"type": "output_text", "text": "nonstream answer"}]}
                            ],
                            "usage": {"input_tokens": 10, "output_tokens": 4}
                        }))
                        .into_response()
                    },
                ),
            )
            .with_state(sender);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut provider = MiniMax::new(
            Some("rust-minimax-fixture"),
            MiniMaxOptions {
                base_url,
                ..MiniMaxOptions::default()
            },
        )
        .unwrap();
        provider.0.official = true;
        let base_chat = Chat {
            temperature: Some(0.5),
            server_tools: vec![ServerTool {
                kind: "web_search".to_owned(),
                name: "search".to_owned(),
                options: Map::new(),
            }],
            ..Chat::default()
        };

        let streamed = provider
            .chat(Chat {
                stream: true,
                ..base_chat.clone()
            })
            .map(|e| e.unwrap())
            .collect::<Vec<_>>()
            .await;
        let wire = observed.try_recv().unwrap();
        assert!(wire.get("temperature").is_none());
        assert!(
            streamed
                .iter()
                .any(|e| matches!(e, Event::Thinking { content } if content == "step 1"))
        );

        let full = provider
            .chat(Chat {
                stream: false,
                ..base_chat
            })
            .map(|e| e.unwrap())
            .collect::<Vec<_>>()
            .await;
        let wire = observed.try_recv().unwrap();
        assert!(wire.get("temperature").is_none());
        assert!(
            full.iter().any(
                |e| matches!(e, Event::Thinking { content } if content == "nonstream thought")
            )
        );
        server.abort();
    }
}
