use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router, routing::post};
use futures_util::{StreamExt, stream};
use molecule_api::ai::{
    AiProvider, Block, CacheTtl, Chat, ChatError, Content, Event, Message, Role, Speed, Thinking,
    Tool, ToolChoice,
};
use molecule_api_ai_anthropic::{Anthropic, Options, tool_id};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use uuid::Uuid;

type Observed = (Value, Option<String>);

#[derive(Clone)]
struct Fixture {
    seen: mpsc::UnboundedSender<Observed>,
    attempts: Arc<AtomicUsize>,
}

async fn serve() -> (String, mpsc::UnboundedReceiver<Observed>, JoinHandle<()>) {
    let (observed, received) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/v1/messages", post(handler))
        .with_state(Fixture {
            seen: observed,
            attempts: Arc::new(AtomicUsize::new(0)),
        });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (endpoint, received, server)
}

fn sse(events: &[Value]) -> Response {
    let content = events
        .iter()
        .map(|event| {
            format!(
                "event: {}\ndata: {event}\n\n",
                event["type"].as_str().unwrap()
            )
        })
        .collect::<String>();
    let chunks = content
        .as_bytes()
        .chunks(31)
        .map(Bytes::copy_from_slice)
        .collect::<Vec<_>>();
    Response::builder()
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header("request-id", "rust-upstream-trace")
        .body(Body::from_stream(stream::iter(
            chunks.into_iter().map(Ok::<_, Infallible>),
        )))
        .unwrap()
}

async fn handler(
    State(fixture): State<Fixture>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    assert_eq!(headers["x-api-key"], "rust-anthropic-fixture");
    assert_eq!(headers["anthropic-version"], "2023-06-01");
    let request_id = headers["x-mol-request-id"].to_str().unwrap();
    let beta = headers
        .get("anthropic-beta")
        .map(|value| value.to_str().unwrap().to_owned());
    fixture.seen.send((body.clone(), beta)).unwrap();
    match body["model"].as_str().unwrap() {
        "rust-truncated" => return sse(&[json!({"type":"message_start","message":{"usage":{"input_tokens":31,"cache_read_input_tokens":6}}})]),
        "rust-overloaded" => return sse(&[json!({"type":"error","error":{"type":"overloaded_error","message":"rust-sensitive-error-body"}})]),
        "rust-foreign" => return sse(&[json!({"type":"content_block_delta","request_id":"rust-foreign-request","index":0,"delta":{"type":"text_delta","text":"rust-foreign-private-text"}})]),
        "rust-backoff" => return (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "60")], Json(json!({}))).into_response(),
        "rust-nonstream" => return Json(json!({
            "id":"rust-full","model":"rust-nonstream","usage":{"input_tokens":4,"output_tokens":8,"output_tokens_details":{"thinking_tokens":2},"server_tool_use":{"web_search_requests":3}},
            "content":[{"type":"thinking","thinking":"rust thought"},{"type":"text","text":"rust response"},{"type":"tool_use","id":"rust-call","name":"rust_tool","input":{"value":1}}],
        })).into_response(),
        _ => {}
    }
    if fixture.attempts.fetch_add(1, Ordering::Relaxed) == 0 {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "0")],
            Json(json!({})),
        )
            .into_response();
    }
    sse(&[
        json!({"type":"message_start","request_id":request_id,"message":{"id":"rust-message","model":"rust-model","metadata":{"user_id":"rust-user"},"usage":{"input_tokens":10,"output_tokens":1,"cache_creation_input_tokens":4,"cache_read_input_tokens":6,"service_tier":"standard"}}}),
        json!({"type":"ping"}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"rust thoughts"}}),
        json!({"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"rust answer"}}),
        json!({"type":"content_block_start","index":2,"content_block":{"type":"server_tool_use","name":"web_search"}}),
        json!({"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"rust-call","name":"rust_tool","input":{}}}),
        json!({"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"{\"x\":"}}),
        json!({"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"1}"}}),
        json!({"type":"content_block_stop","index":3}),
        json!({"type":"message_delta","usage":{"output_tokens":9,"output_tokens_details":{"thinking_tokens":2},"server_tool_use":{"web_search_requests":2}}}),
        json!({"type":"message_stop"}),
    ])
}

fn message(text: &str) -> Message {
    Message {
        role: Role::User,
        content: Content::Text(text.to_owned()),
        reasoning: None,
    }
}

fn params(model: &str) -> Chat {
    Chat {
        messages: vec![message("rust-test prompt")],
        model: Some(model.to_owned()),
        ..Chat::default()
    }
}

fn provider(url: String) -> Anthropic {
    Anthropic::new(
        Some("rust-anthropic-fixture"),
        Options {
            base_url: url,
            timeout: Duration::from_secs(8),
            ..Options::default()
        },
    )
    .unwrap()
}

#[tokio::test]
async fn anthropic_streaming_preserves_request_shape_usage_and_tool_blocks() {
    let (url, mut observed, server) = serve().await;
    let api = provider(url);
    let mut request = params("rust-model");
    request.messages.push(Message {
        role: Role::System,
        content: Content::Text("rust inline system".to_owned()),
        reasoning: None,
    });
    request.system = Some("rust top-level system".to_owned());
    request.end_user_id = Some("rust-user".to_owned());
    request.request_id = Some("rust-request-id".to_owned());
    request.thinking = Some(Thinking {
        budget_tokens: 0,
        effort: Some("low".to_owned()),
    });
    request.temperature = Some(0.1);
    request.speed = Some(Speed::Fast);
    request.cache_ttl = Some(CacheTtl::OneHour);
    request.tool_choice = ToolChoice::Required;
    request.tools.push(Tool {
        name: "rust_tool".to_owned(),
        description: "Fixture".to_owned(),
        input_schema: json!({"type":"object"}),
    });
    let events = api
        .chat(request)
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    let first = observed.try_recv().unwrap();
    assert_eq!(observed.try_recv().unwrap(), first);
    let (body, beta) = first;
    assert_eq!(beta.as_deref(), Some("fast-mode-2026-02-01"));
    assert_eq!(
        body["cache_control"],
        json!({"type":"ephemeral","ttl":"1h"})
    );
    assert_eq!(
        body["system"][0]["text"],
        "rust top-level system\n\nrust inline system"
    );
    assert_eq!(body["messages"].as_array().unwrap().len(), 1);
    assert_eq!(body["metadata"], json!({"user_id":"rust-user"}));
    assert_eq!(body["thinking"], json!({"type":"adaptive"}));
    assert_eq!(body["output_config"]["effort"], "low");
    assert!(body.get("temperature").is_none());
    assert_eq!(body["tool_choice"], json!({"type":"any"}));
    assert_eq!(body["tools"][0]["cache_control"]["ttl"], "1h");
    assert!(events.iter().any(|event| matches!(event, Event::Usage { usage } if usage.input_tokens == 10 && usage.cache_read_input_tokens == Some(6) && usage.output_tokens == 1)));
    assert!(events.iter().any(
        |event| matches!(event, Event::Usage { usage } if usage.web_search_requests == Some(1))
    ));
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::ToolUse{input, ..} if input == &json!({"x":1})))
    );
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::Thinking{content} if content == "rust thoughts"))
    );
    let Event::Done {
        usage,
        provider: Some(meta),
    } = events.last().unwrap()
    else {
        panic!("missing completed usage");
    };
    assert_eq!(
        (
            usage.output_tokens,
            usage.reasoning_output_tokens,
            usage.web_search_requests,
            usage.speed
        ),
        (9, Some(2), Some(2), Some(Speed::Standard))
    );
    assert_eq!(meta.response_id.as_deref(), Some("rust-message"));
    assert_eq!(meta.trace_id.as_deref(), Some("rust-upstream-trace"));
    server.abort();
}

#[tokio::test]
async fn anthropic_nonstreaming_maps_cross_provider_tool_ids_and_legacy_thinking() {
    let (url, mut observed, server) = serve().await;
    let api = provider(url);
    let mut request = params("rust-nonstream");
    let id = "rust:prior🦀";
    request.stream = false;
    request.thinking = Some(Thinking {
        budget_tokens: 1024,
        effort: None,
    });
    request.max_tokens = Some(2048);
    request.messages.extend([
        Message {
            role: Role::Assistant,
            reasoning: None,
            content: Content::Blocks(vec![Block::ToolUse {
                id: id.to_owned(),
                name: "rust_tool".to_owned(),
                input: json!({"arg":1}),
                signature: None,
            }]),
        },
        Message {
            role: Role::User,
            reasoning: None,
            content: Content::Blocks(vec![
                Block::ToolResult {
                    tool_use_id: id.to_owned(),
                    content: "rust fixture".into(),
                },
                Block::Document {
                    media_type: "application/pdf".to_owned(),
                    data: "AAAA".to_owned(),
                    filename: None,
                },
            ]),
        },
    ]);
    let events = api
        .chat(request)
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    let (wire, beta) = observed.try_recv().unwrap();
    assert_eq!(beta.as_deref(), Some("interleaved-thinking-2025-05-14"));
    assert_eq!(
        wire["thinking"],
        json!({"type":"enabled","budget_tokens":1024})
    );
    assert!(wire.get("stream").is_none());
    let normalized = tool_id(id);
    assert_eq!(wire["messages"][1]["content"][0]["id"], normalized);
    assert_eq!(wire["messages"][2]["content"][0]["tool_use_id"], normalized);
    assert_eq!(
        wire["messages"][2]["content"][1]["source"]["media_type"],
        "application/pdf"
    );
    assert!(matches!(events.first(), Some(Event::Thinking{content}) if content == "rust thought"));
    assert!(
        matches!(events.last(), Some(Event::Done{usage,provider:None}) if usage.web_search_requests == Some(3) && usage.reasoning_output_tokens == Some(2))
    );
    assert_ne!(tool_id("rust:prior🦀"), tool_id("rust|prior🦀"));
    assert_eq!(tool_id("rust-tool_2"), "rust-tool_2");
    server.abort();
}

#[tokio::test]
async fn anthropic_truncation_overload_and_cancellation_keep_usage_and_redact_errors() {
    let (url, mut observed, server) = serve().await;
    let api = provider(url);
    for model in ["rust-truncated", "rust-overloaded", "rust-foreign"] {
        let events = api
            .chat(params(model))
            .map(|event| event.unwrap())
            .collect::<Vec<_>>()
            .await;
        assert!(
            matches!(events.last(), Some(Event::Error { error_key: Some(key), message }) if key == "ai.error.apiError" && !message.contains("rust-sensitive"))
        );
        assert!(!events.iter().any(|event| matches!(event, Event::Done { .. }) || matches!(event, Event::Text {content} if content == "rust-foreign-private-text")));
        if model == "rust-truncated" {
            assert!(
                events
                    .iter()
                    .any(|event| matches!(event, Event::Usage{usage} if usage.input_tokens == 31))
            );
        }
        assert_eq!(observed.try_recv().unwrap().0["model"], model);
    }
    let request = params("rust-backoff");
    let cancel = request.cancellation.clone();
    let mut chat = api.chat(request);
    let observe_then_cancel = async {
        assert_eq!(observed.recv().await.unwrap().0["model"], "rust-backoff");
        cancel.cancel();
    };
    let (event, ()) = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(chat.next(), observe_then_cancel)
    })
    .await
    .unwrap();
    assert!(matches!(event, Some(Err(ChatError::Cancelled))));
    assert!(chat.next().await.is_none());
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured Anthropic credentials and sends one small public fixture"]
async fn anthropic_live_messages_stream_reports_text_and_usage() {
    let provider =
        Anthropic::from_env().unwrap_or_else(|_| panic!("Anthropic configuration unavailable"));
    let params = Chat {
        model: Some("claude-haiku-5-5".to_owned()),
        max_tokens: Some(32),
        messages: vec![message("Rust fixture. Reply with exactly the word rust.")],
        request_id: Some(format!("rust-anthropic-{}", Uuid::new_v4())),
        ..Chat::default()
    };
    let mut stream = provider.chat(params);
    let mut text = String::new();
    let mut metered = false;
    while let Some(event) = stream.next().await {
        match event {
            Ok(Event::Text { content }) => text.push_str(&content),
            Ok(Event::Done { usage, .. }) => {
                metered = usage.input_tokens > 0 && usage.output_tokens > 0
            }
            Ok(Event::Error { .. }) | Err(_) => panic!("Anthropic live stream returned an error"),
            _ => {}
        }
    }
    assert!(
        metered && text.to_ascii_lowercase().contains("rust"),
        "missing live text or usage"
    );
}
