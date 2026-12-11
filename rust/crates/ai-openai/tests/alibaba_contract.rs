use std::{
    collections::BTreeMap,
    path::Path,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use futures_util::StreamExt;
use molecule_api::ai::{
    AiProvider, CacheTtl, Chat, Content, Event, Message, Role, ServerTool, Thinking, Tool,
    ToolChoice,
};
use molecule_api::secrets::Definitions;
use molecule_api_ai_openai::{Alibaba, AlibabaOptions};
use serde_json::{Map, Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use uuid::Uuid;

fn chat(content: &str) -> Chat {
    Chat {
        messages: vec![Message {
            role: Role::User,
            content: Content::Text(content.to_owned()),
            reasoning: None,
        }],
        request_id: Some(format!("rust-alibaba-{}", Uuid::new_v4())),
        end_user_id: Some("rust-conformance".to_owned()),
        max_tokens: Some(256),
        ..Chat::default()
    }
}

fn search() -> ServerTool {
    ServerTool {
        kind: "web_search".to_owned(),
        name: "search".to_owned(),
        options: Map::new(),
    }
}

async fn reply(
    State(sender): State<mpsc::UnboundedSender<(HeaderMap, Value)>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let streaming = body["stream"] == true;
    sender.send((headers, body)).unwrap();
    if !streaming {
        return Json(json!({
            "id": "rust-dashscope-buffered",
            "choices": [{"message": {
                "content": "rust buffered text",
                "tool_calls": [{"id": "rust-lookup", "function": {"name": "lookup", "arguments": "{\"rust\":true}"}}]
            }}],
            "usage": {
                "prompt_tokens": 21, "completion_tokens": 5,
                "prompt_tokens_details": {"cached_tokens": 4, "cache_creation_input_tokens": 3, "cache_write_tokens": 7},
                "completion_tokens_details": {"reasoning_tokens": 2}
            }
        })).into_response();
    }
    (
        [("content-type", "text/event-stream")],
        concat!(
            "data: {\"id\":\"rust-dashscope-fixture\",\"choices\":[{\"delta\":{\"reasoning_content\":\"rust reasoning\",\"content\":\"rust answer\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,\"prompt_tokens_details\":{\"cached_tokens\":4,\"cache_write_tokens\":2}}}\n\n",
            "data: {\"usage\":{\"prompt_tokens_details\":{\"cache_creation_input_tokens\":0}}}\n\n",
            "data: [DONE]\n\n"
        ),
    ).into_response()
}

async fn events(provider: &Alibaba, params: Chat) -> Vec<Event> {
    provider
        .chat(params)
        .map(|event| event.unwrap())
        .collect()
        .await
}

#[tokio::test]
async fn alibaba_chat_uses_native_thinking_and_keeps_search_off_compatible_hosts() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/compatible-mode/v1/chat/completions", post(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/compatible-mode", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Alibaba::new(
        Some("rust-dashscope-fixture"),
        AlibabaOptions {
            base_url,
            model_map: BTreeMap::from([("qwen4-max".to_owned(), "rust-qwen-fixture".to_owned())]),
            ..AlibabaOptions::default()
        },
    )
    .unwrap();
    let output = events(
        &provider,
        Chat {
            system: Some("rust system prompt".to_owned()),
            cache_ttl: Some(CacheTtl::Default),
            thinking: Some(Thinking {
                budget_tokens: 100,
                effort: Some("medium".to_owned()),
            }),
            temperature: Some(0.5),
            server_tools: vec![search()],
            stream: true,
            ..chat("rust fixture")
        },
    )
    .await;
    let (headers, body) = requests.try_recv().unwrap();
    assert_eq!(headers["authorization"], "Bearer rust-dashscope-fixture");
    assert!(
        headers["x-mol-request-id"]
            .to_str()
            .unwrap()
            .starts_with("rust-alibaba-")
    );
    assert_eq!(body["user"], "rust-conformance");
    assert_eq!(body["model"], "rust-qwen-fixture");
    assert_eq!(
        body["messages"][0]["content"][0]["cache_control"]["type"],
        "ephemeral"
    );
    assert_eq!(body["enable_thinking"], true);
    assert_eq!(body["thinking_budget"], 100);
    assert!(body.get("temperature").is_none());
    assert!(body.get("reasoning_effort").is_none());
    assert!(body.get("tools").is_none());
    assert!(
        matches!(output.last(), Some(Event::Done {usage,..}) if usage.input_tokens == 4 && usage.cache_read_input_tokens == Some(4) && usage.cache_creation_input_tokens == Some(2) && usage.output_tokens == 5)
    );
    server.abort();
}

#[tokio::test]
#[ignore = "requires the exact published Alibaba streaming and buffered provider"]
async fn alibaba_matches_published_chat_controls_and_usage() {
    let entry = std::env::var_os("MOLECULE_TEST_ALIBABA_JS_MODULE")
        .expect("set the published Alibaba provider entry point");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/alibaba-reference.mjs");
    let (tx, mut requests) = mpsc::unbounded_channel();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/compatible-mode", listener.local_addr().unwrap());
    let app = Router::new()
        .route(
            "/compatible-mode/v1/chat/completions",
            post(reference_reply),
        )
        .with_state(ReferenceState {
            calls: tx,
            retries: Arc::default(),
        });
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let output = tokio::task::spawn_blocking({
        let base_url = base_url.clone();
        move || {
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .arg(fixture)
                .arg(entry)
                .arg(base_url)
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "published Alibaba chat fixture failed"
    );
    let published: Value = serde_json::from_slice(&output.stdout).unwrap();
    let expected = (0..6)
        .map(|_| requests.try_recv().unwrap())
        .collect::<Vec<_>>();
    assert!(requests.try_recv().is_err());

    let (observed, mut observations) = mpsc::unbounded_channel();
    let provider = Alibaba::new(
        Some("rust-dashscope-fixture"),
        AlibabaOptions {
            base_url,
            model_map: BTreeMap::from([("qwen4-max".to_owned(), "rust-qwen-fixture".to_owned())]),
            ..AlibabaOptions::default()
        },
    )
    .unwrap()
    .with_rate_limit_observer(Arc::new(move |event| {
        assert!(event.retry_in_ms < 500);
        let mut normalized = json!(event);
        normalized.as_object_mut().unwrap().remove("retryInMs");
        if let Some(error) = &event.upstream_error {
            normalized["upstreamError"] = json!({
                "type": error.error_type.as_ref().unwrap().expose(),
                "message": error.message.as_ref().unwrap().expose(),
            });
        }
        observed.send(normalized).unwrap();
    }));
    let base = Chat {
        system: Some("rust system prompt".to_owned()),
        request_id: Some("rust-alibaba-published".to_owned()),
        ..chat("rust fixture")
    };
    let streaming = events(
        &provider,
        Chat {
            stream: true,
            cache_ttl: Some(CacheTtl::Default),
            thinking: Some(Thinking {
                budget_tokens: 100,
                effort: Some("medium".to_owned()),
            }),
            temperature: Some(0.5),
            ..base.clone()
        },
    )
    .await;
    let buffered = events(
        &provider,
        Chat {
            stream: false,
            tool_choice: ToolChoice::Named("lookup".to_owned()),
            tools: vec![Tool {
                name: "lookup".to_owned(),
                description: "Rust fixture lookup".to_owned(),
                input_schema: json!({"type": "object"}),
            }],
            temperature: Some(0.25),
            extra_body: Map::from_iter([
                ("top_p".to_owned(), json!(0.9)),
                ("model".to_owned(), json!("rust-ignored-override")),
                ("stream".to_owned(), json!(true)),
            ]),
            ..base.clone()
        },
    )
    .await;
    let message = |content: &str| chat(content).messages;
    let mut rejected = Vec::new();
    for content in ["rust-quota", "rust-context"] {
        let output = events(
            &provider,
            Chat {
                messages: message(content),
                ..base.clone()
            },
        )
        .await;
        assert!(matches!(output.as_slice(), [Event::Error { .. }]));
        rejected.extend(output);
    }
    let recovered = events(
        &provider,
        Chat {
            stream: false,
            messages: message("rust-overload"),
            ..base
        },
    )
    .await;

    for (headers, body) in expected {
        let (actual_headers, actual_body) = requests.try_recv().unwrap();
        for name in ["authorization", "content-type", "x-mol-request-id"] {
            assert_eq!(headers[name], actual_headers[name]);
        }
        assert_eq!(actual_body, body);
    }
    assert!(requests.try_recv().is_err());
    assert_eq!(snapshot(streaming, true), published["streaming"]);
    assert_eq!(snapshot(buffered, false), published["buffered"]);
    assert_eq!(json!(rejected), published["rejected"]);
    assert_eq!(snapshot(recovered, false), published["recovered"]);
    assert_eq!(
        json!([
            observations.try_recv().unwrap(),
            observations.try_recv().unwrap()
        ]),
        published["observations"]
    );
    assert!(observations.try_recv().is_err());
    let credentials = Definitions::default();
    Alibaba::register_secrets(&credentials);
    let key = credentials.get("DASHSCOPE_API_KEY").unwrap();
    assert_eq!(
        json!([{
            "key": key.key, "description": key.description, "required": key.required,
            "helpUrl": key.help_url, "example": key.example,
        }]),
        published["secrets"]
    );
    assert_eq!(
        published["buffered"][2]["usage"]["cacheCreationInputTokens"],
        3
    );
    server.abort();
}

#[derive(Clone)]
struct ReferenceState {
    calls: mpsc::UnboundedSender<(HeaderMap, Value)>,
    retries: Arc<AtomicUsize>,
}

async fn reference_reply(
    State(state): State<ReferenceState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let content = body["messages"].as_array().unwrap().last().unwrap()["content"]
        .as_str()
        .unwrap();
    let (status, code, message) = match content {
        "rust-quota" => (
            StatusCode::TOO_MANY_REQUESTS,
            "BudgetLimitExceeded",
            "rust quota fixture",
        ),
        "rust-context" => (
            StatusCode::BAD_REQUEST,
            "InvalidParameter",
            "Range of input exceeded",
        ),
        "rust-overload" if state.retries.fetch_add(1, Ordering::SeqCst) % 2 == 0 => (
            StatusCode::SERVICE_UNAVAILABLE,
            "Overloaded",
            "rust overload fixture",
        ),
        _ => return reply(State(state.calls), headers, Json(body)).await,
    };
    state.calls.send((headers, body)).unwrap();
    (
        status,
        [(header::RETRY_AFTER, "0")],
        Json(json!({"error": {"code": code, "message": message}})),
    )
        .into_response()
}

fn snapshot(events: Vec<Event>, streaming: bool) -> Value {
    Value::Array(events.into_iter().filter_map(|event| {
        match event {
            Event::Text { .. } | Event::Thinking { .. } | Event::ToolUse { .. } => Some(json!(event)),
            Event::Done { usage, provider } if streaming => {
                let meta = provider.expect("stream includes call metadata");
                Some(json!({"type": "done", "usage": usage, "provider": {"requestId": meta.request_id, "endpoint": meta.endpoint}}))
            }
            Event::Done { usage, .. } => Some(json!({"type": "done", "usage": usage})),
            Event::Error { .. } => panic!("Alibaba chat fixture emitted an error"),
            _ => None,
        }
    }).collect())
}

#[tokio::test]
#[ignore = "requires configured Alibaba Model Studio credentials for one small live chat request"]
async fn alibaba_live_chat_reports_text_and_usage() {
    let provider =
        Alibaba::from_env().unwrap_or_else(|_| panic!("Alibaba configuration unavailable"));
    let output = events(
        &provider,
        Chat {
            stream: true,
            ..chat("Reply with the single word rust.")
        },
    )
    .await;
    assert!(output.iter().any(|event| matches!(event, Event::Text {content} if content.to_ascii_lowercase().contains("rust"))), "Alibaba live chat produced no answer");
    assert!(
        matches!(output.last(), Some(Event::Done {usage,..}) if usage.input_tokens > 0 && usage.output_tokens > 0),
        "Alibaba live chat did not report usage"
    );
}

#[tokio::test]
#[ignore = "requires configured Alibaba Model Studio credentials for one public web search"]
async fn alibaba_live_responses_reports_web_search_and_usage() {
    let provider =
        Alibaba::from_env().unwrap_or_else(|_| panic!("Alibaba configuration unavailable"));
    let output = events(&provider, Chat {
        // Model Studio serves web-search Responses on Qwen Plus. The default
        // Qwen4 Max model can return response.failed for this route with the same key.
        model: Some("qwen3.7-plus".to_owned()),
        server_tools: vec![search()],
        max_tokens: Some(512),
        stream: true,
        ..chat("Use the web search tool to find NASA's latest press release on its official public website. Report the headline and source URL in one sentence.")
    }).await;
    assert!(
        output
            .iter()
            .any(|event| matches!(event, Event::Text {content} if !content.trim().is_empty())),
        "Alibaba live Responses produced no answer"
    );
    assert!(
        matches!(output.last(), Some(Event::Done {usage,provider:Some(meta)}) if usage.input_tokens > 0 && usage.output_tokens > 0 && usage.web_search_requests.is_some_and(|count| count > 0) && meta.endpoint.as_deref().is_some_and(|endpoint| endpoint.ends_with("/v1/responses"))),
        "Alibaba live Responses did not report a billable web search"
    );
}
