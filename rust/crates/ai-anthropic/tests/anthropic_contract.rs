use std::convert::Infallible;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router, routing::post};
use futures_util::{StreamExt, stream};
use molecule_api::ai::{
    AiProvider, Block, CacheTtl, Chat, ChatError, Content, Event, Message, RateLimitEvent, Role,
    ServerTool, Speed, Thinking, Tool, ToolChoice,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::Definitions;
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
async fn anthropic_names_the_current_opus_when_the_caller_gives_no_model() {
    // The TypeScript bond's default: the current Opus in the ai-models catalog.
    // The workspace gate (verify-model-defaults.mjs) refuses a default the
    // catalog has superseded, so the two literals move together
    // (opus-5-5 → opus-5-6 on 2026-12-21).
    assert_eq!(Options::default().model, "claude-opus-5-6");
    let (url, mut observed, server) = serve().await;
    let api = provider(url);
    let mut request = Chat::default();
    request.messages.push(message("rust default-model prompt"));
    let events = api
        .chat(request)
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    // The fixture answers the first send with an overload, so the retry repeats it.
    let first = observed.try_recv().unwrap();
    assert_eq!(observed.try_recv().unwrap(), first);
    assert_eq!(first.0["model"], "claude-opus-5-6");
    assert!(first.1.is_none());
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::Text { content } if content == "rust answer"))
    );
    assert!(matches!(events.last(), Some(Event::Done { .. })));
    server.abort();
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

#[test]
fn anthropic_registers_secret_definition_and_enforces_keyless_endpoint_rules() {
    let definitions = Definitions::default();
    Anthropic::register_secrets(&definitions);
    let definition = definitions
        .get("ANTHROPIC_API_KEY")
        .expect("ANTHROPIC_API_KEY registered");
    assert!(definition.required);
    assert_eq!(
        definition.help_url.as_deref(),
        Some("https://console.anthropic.com/settings/keys")
    );
    assert!(definition.description.contains("Anthropic API key"));

    // Official host requires an API key (including trailing-dot FQDN).
    assert!(matches!(
        Anthropic::new(None, Options::default()),
        Err(HttpError::InvalidConfiguration)
    ));
    assert!(matches!(
        Anthropic::new(
            Some(""),
            Options {
                base_url: "https://api.anthropic.com.".to_owned(),
                ..Options::default()
            },
        ),
        Err(HttpError::InvalidConfiguration)
    ));

    // Custom HTTPS / loopback endpoints allow keyless configuration.
    assert!(
        Anthropic::new(
            None,
            Options {
                base_url: "https://claude.local-proxy.test/anthropic".to_owned(),
                ..Options::default()
            },
        )
        .is_ok()
    );
    assert!(
        Anthropic::new(
            None,
            Options {
                base_url: "http://127.0.0.1:9999".to_owned(),
                ..Options::default()
            },
        )
        .is_ok()
    );
}

#[tokio::test]
async fn anthropic_error_sanitization_rate_limit_observer_and_http_error_callbacks() {
    type BodyLog = Arc<Mutex<Vec<Observed>>>;

    #[derive(Clone)]
    struct EdgeState {
        calls: Arc<AtomicUsize>,
        bodies: BodyLog,
    }

    async fn edge_handler(
        State(state): State<EdgeState>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> Response {
        let auth = headers
            .get("x-api-key")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        state.bodies.lock().unwrap().push((body.clone(), auth));
        match body["model"].as_str().unwrap_or_default() {
            "err-401" => (
                StatusCode::UNAUTHORIZED,
                Json(json!({"error": {"type": "authentication_error", "message": "Invalid secret-token"}})),
            )
                .into_response(),
            "err-400-plain" => (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": {"type": "invalid_request_error", "message": "max_tokens must be > 0"}})),
            )
                .into_response(),
            "err-400-context" => (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": {"message": "input exceeds maximum context_length_exceeded"}})),
            )
                .into_response(),
            "err-400-billing" => (
                StatusCode::BAD_REQUEST,
                "Your credit balance is too low to access the API",
            )
                .into_response(),
            "err-500" => (StatusCode::INTERNAL_SERVER_ERROR, "internal-stack-trace").into_response(),
            "err-200-html" => (StatusCode::OK, "<html>proxy interstitial</html>").into_response(),
            "err-429-exhaust" => {
                state.calls.fetch_add(1, Ordering::Relaxed);
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    [(header::RETRY_AFTER, "0")],
                    Json(json!({"error": {"type": "rate_limit_error", "message": "too many requests"}})),
                )
                    .into_response()
            }
            "err-429-http-date" => {
                let attempt = state.calls.fetch_add(1, Ordering::Relaxed);
                if attempt == 0 {
                    return (
                        StatusCode::TOO_MANY_REQUESTS,
                        [(header::RETRY_AFTER, "Wed, 21 Oct 2026 07:28:00 GMT")],
                        Json(json!({"error": {"type": "rate_limit_error", "message": "slow down"}})),
                    )
                        .into_response();
                }
                Json(json!({
                    "id": "msg_after_retry",
                    "model": "err-429-http-date",
                    "usage": {"input_tokens": 3, "output_tokens": 2},
                    "content": [{"type": "text", "text": "ok"}]
                }))
                .into_response()
            }
            "stream-zero-cache-delta" => sse(&[
                json!({"type": "message_start", "message": {"id": "msg_cache", "model": "claude-served", "usage": {"input_tokens": 100, "cache_creation_input_tokens": 20, "cache_read_input_tokens": 50}}}),
                json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "cached"}}),
                json!({"type": "message_delta", "usage": {"input_tokens": 0, "output_tokens": 12, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}}),
                json!({"type": "message_stop"}),
            ]),
            _ => Json(json!({
                "id": "msg_ok",
                "model": "ok",
                "usage": {"input_tokens": 1, "output_tokens": 1},
                "content": [{"type": "text", "text": "ok"}]
            }))
            .into_response(),
        }
    }

    let state = EdgeState {
        calls: Arc::new(AtomicUsize::new(0)),
        bodies: Arc::new(Mutex::new(Vec::new())),
    };
    let app = Router::new()
        .route("/prefix/v1/messages", post(edge_handler))
        .with_state(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/prefix", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let observed_rate_limits: Arc<Mutex<Vec<RateLimitEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let observer_sink = observed_rate_limits.clone();
    let api = Anthropic::new(
        None,
        Options {
            base_url: endpoint.clone(),
            timeout: Duration::from_secs(10),
            ..Options::default()
        },
    )
    .unwrap()
    .with_rate_limit_observer(Arc::new(move |event| {
        observer_sink.lock().unwrap().push(event.clone());
    }));

    // Verify sanitized HTTP error messages and on_provider_http_error reporting.
    for (model, expected_msg, expected_status) in [
        ("err-401", "AI service configuration error.", 401),
        (
            "err-400-plain",
            "AI request was invalid — check the model and request parameters.",
            400,
        ),
        (
            "err-400-context",
            "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
            400,
        ),
        (
            "err-400-billing",
            "AI service is unavailable — provider credit balance too low.",
            400,
        ),
        ("err-500", "AI service error. Please try again.", 500),
    ] {
        let http_errors = Arc::new(Mutex::new(Vec::new()));
        let sink = http_errors.clone();
        let mut req = params(model);
        req.on_provider_http_error = Some(Arc::new(move |rejection| {
            sink.lock().unwrap().push(rejection.status);
        }));
        let events = api
            .chat(req)
            .map(|item| item.unwrap())
            .collect::<Vec<_>>()
            .await;
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0],
            Event::Error {
                message,
                error_key: Some(key)
            } if message == expected_msg && key == "ai.error.apiError"
        ));
        assert_eq!(*http_errors.lock().unwrap(), vec![expected_status]);
    }

    // Keyless custom endpoint must omit x-api-key header.
    assert!(state.bodies.lock().unwrap()[0].1.is_none());

    // Non-JSON 200 on stream:false yields sanitized error event.
    let mut non_json = params("err-200-html");
    non_json.stream = false;
    let events = api
        .chat(non_json)
        .map(|item| item.unwrap())
        .collect::<Vec<_>>()
        .await;
    assert!(matches!(
        events.as_slice(),
        [Event::Error { message, error_key: Some(key) }]
            if message == "AI service error. Please try again." && key == "ai.error.apiError"
    ));

    // Exhausted 429 invokes on_rate_limit on every attempt (including final will_retry: false)
    // and on_provider_wait only on retried attempts.
    let wait_events = Arc::new(Mutex::new(Vec::new()));
    let wait_sink = wait_events.clone();
    let mut req = params("err-429-exhaust");
    req.on_provider_wait = Some(Arc::new(move |event| {
        wait_sink.lock().unwrap().push(event.attempt);
    }));
    let events = api
        .chat(req)
        .map(|item| item.unwrap())
        .collect::<Vec<_>>()
        .await;
    assert!(matches!(
        events.as_slice(),
        [Event::Error { message, .. }] if message == "AI rate limit exceeded. Please try again shortly."
    ));
    {
        let rl = observed_rate_limits.lock().unwrap();
        assert_eq!(rl.len(), 4);
        assert_eq!(rl[0].attempt, 1);
        assert!(rl[0].will_retry);
        assert_eq!(rl[0].retry_after_seconds, Some(0));
        assert_eq!(
            rl[0]
                .upstream_error
                .as_ref()
                .and_then(|e| e.error_type.as_ref())
                .map(|v| v.expose()),
            Some("rate_limit_error")
        );
        assert_eq!(rl[3].attempt, 4);
        assert!(!rl[3].will_retry);
        assert_eq!(rl[3].retry_in_ms, 0);
    }
    assert_eq!(*wait_events.lock().unwrap(), vec![1, 2, 3]);

    // HTTP-date Retry-After falls back to exponential backoff (>=1000ms) and panicking observer does not break retries.
    state.calls.store(0, Ordering::Relaxed);
    observed_rate_limits.lock().unwrap().clear();
    let seen_date = Arc::new(Mutex::new(Vec::new()));
    let seen_date_sink = seen_date.clone();
    let resilient = Anthropic::new(
        None,
        Options {
            base_url: endpoint.clone(),
            timeout: Duration::from_secs(10),
            ..Options::default()
        },
    )
    .unwrap()
    .with_rate_limit_observer(Arc::new(move |event| {
        seen_date_sink.lock().unwrap().push(event.clone());
        panic!("observer failure must be isolated");
    }));
    let mut date_req = params("err-429-http-date");
    date_req.stream = false;
    let events = resilient
        .chat(date_req)
        .map(|item| item.unwrap())
        .collect::<Vec<_>>()
        .await;
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::Text { content } if content == "ok"))
    );
    {
        let date_hits = seen_date.lock().unwrap();
        assert_eq!(date_hits.len(), 1);
        assert_eq!(date_hits[0].retry_after_seconds, None);
        assert!((1_000..1_500).contains(&date_hits[0].retry_in_ms));
    }

    // Streaming message_delta with 0 cache/input counters must preserve message_start totals,
    // custom endpoint path must be preserved in ResponseMeta, and attachment/named tool_choice/server_tools/extra_body serialize properly.
    let mut rich = params("stream-zero-cache-delta");
    rich.messages.push(Message {
        role: Role::User,
        reasoning: None,
        content: Content::Blocks(vec![
            Block::Image {
                media_type: "image/png".to_owned(),
                data: "AAAA".to_owned(),
            },
            Block::Audio {
                media_type: "audio/mp3".to_owned(),
                data: "BBBB".to_owned(),
            },
            Block::Video {
                media_type: "video/mp4".to_owned(),
                data: "CCCC".to_owned(),
            },
        ]),
    });
    rich.tools.push(Tool {
        name: "commit".to_owned(),
        description: "Commit".to_owned(),
        input_schema: json!({"type": "object"}),
    });
    rich.server_tools.push(ServerTool {
        kind: "web_search_20250305".to_owned(),
        name: "web_search".to_owned(),
        options: serde_json::Map::new(),
    });
    rich.tool_choice = ToolChoice::Named("commit".to_owned());
    rich.extra_body.insert("top_k".to_owned(), json!(40));
    rich.extra_body
        .insert("model".to_owned(), json!("hijacked"));
    let events = api
        .chat(rich)
        .map(|item| item.unwrap())
        .collect::<Vec<_>>()
        .await;
    let Event::Done {
        usage,
        provider: Some(meta),
    } = events.last().unwrap()
    else {
        panic!("expected Done with provider metadata");
    };
    assert_eq!(usage.input_tokens, 100);
    assert_eq!(usage.output_tokens, 12);
    assert_eq!(usage.cache_creation_input_tokens, Some(20));
    assert_eq!(usage.cache_read_input_tokens, Some(50));
    assert_eq!(
        meta.endpoint.as_deref(),
        Some(format!("{endpoint}/v1/messages").as_str())
    );
    let bodies = state.bodies.lock().unwrap();
    let sent = &bodies.last().unwrap().0;
    assert_eq!(sent["model"], "stream-zero-cache-delta");
    assert_eq!(sent["top_k"], 40);
    assert_eq!(
        sent["tool_choice"],
        json!({"type": "tool", "name": "commit"})
    );
    assert_eq!(sent["tools"][1]["type"], "web_search_20250305");
    assert_eq!(
        sent["messages"][1]["content"][0]["source"]["media_type"],
        "image/png"
    );
    assert_eq!(
        sent["messages"][1]["content"][1]["text"],
        "[Audio attachment (audio/mp3) — not supported by this provider]"
    );
    assert_eq!(
        sent["messages"][1]["content"][2]["text"],
        "[Video attachment (video/mp4) — not supported by this provider]"
    );
    server.abort();
}
