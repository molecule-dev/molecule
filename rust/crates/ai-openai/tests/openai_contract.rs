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
    AiProvider, Block, Chat, ChatError, Content, Event, Message, Role, Thinking, Tool, ToolChoice,
};
use molecule_api_ai_openai::{Api, OpenAi, Options};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

#[derive(Clone)]
struct Fixture {
    seen: mpsc::UnboundedSender<Value>,
    retries: Arc<AtomicUsize>,
}

fn stream_response(values: &[Value], marker: bool) -> Response {
    let mut document = ": rust-keepalive\r\n\r\n".to_owned();
    for data in values {
        document.push_str(&format!("data: {data}\r\n\r\n"));
    }
    if marker {
        document.push_str("data: [DONE]\r\n\r\n");
    }
    let fragments = document
        .as_bytes()
        .chunks(17)
        .map(Bytes::copy_from_slice)
        .collect::<Vec<_>>();
    Response::builder()
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header("x-request-id", "rust-upstream-trace")
        .body(Body::from_stream(stream::iter(
            fragments.into_iter().map(Ok::<_, Infallible>),
        )))
        .unwrap()
}

async fn responses(
    State(fixture): State<Fixture>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-openai-local-fixture"
    );
    let request_id = headers["x-mol-request-id"].to_str().unwrap();
    fixture.seen.send(body.clone()).unwrap();
    match body["model"].as_str().unwrap() {
        "rust-quota" => return (StatusCode::TOO_MANY_REQUESTS, Json(json!({"error":{"code":"insufficient_quota","message":"rust-sensitive-error-body"}}))).into_response(),
        "rust-backoff" => return (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "60")], Json(json!({"error":{"code":"rate_limit_error"}}))).into_response(),
        "rust-foreign" => return stream_response(&[json!({"type":"response.output_text.delta","request_id":"rust-foreign-request","delta":"rust-foreign-private-text"})], false),
        "rust-truncated" => return stream_response(&[json!({"type":"response.output_text.delta","delta":"partial"})], false),
        "rust-provider-error" => return stream_response(&[json!({"type":"response.failed","response":{"error":{"code":"overloaded_error","message":"rust-sensitive-error-body"}}})], false),
        "rust-nonstream" => return Json(json!({"id":"rust-nonstream-response","model":"rust-nonstream","output":[{"type":"message","content":[{"type":"output_text","text":"rust complete"}]}],"usage":{"input_tokens":4,"output_tokens":2}})).into_response(),
        _ => {}
    }
    if fixture.retries.fetch_add(1, Ordering::Relaxed) == 0 {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "0")],
            Json(json!({})),
        )
            .into_response();
    }
    stream_response(
        &[
            json!({"type":"response.created","request_id":request_id,"response":{"id":"rust-response","model":"rust-openai","user":"rust-user"}}),
            json!({"type":"response.output_text.delta","delta":"rust 🦀"}),
            json!({"type":"response.output_item.added","item":{"id":"rust-search","type":"web_search_call"}}),
            json!({"type":"response.output_item.done","item":{"id":"rust-reasoning","type":"reasoning","encrypted_content":"rust-encrypted"}}),
            json!({"type":"response.output_item.done","item":{"id":"rust-search","type":"web_search_call"}}),
            json!({"type":"response.output_item.added","item":{"type":"function_call","id":"rust-item","call_id":"rust-call","name":"rust_tool"}}),
            json!({"type":"response.function_call_arguments.delta","item_id":"rust-item","delta":"🦀"}),
            json!({"type":"response.output_item.done","item":{"type":"function_call","id":"rust-item","call_id":"rust-call","name":"rust_tool","arguments":"{\"x\":1}"}}),
            json!({"type":"response.completed","response":{"id":"rust-response","model":"rust-openai","usage":{"input_tokens":20,"output_tokens":5,"input_tokens_details":{"cached_tokens":10,"cache_write_tokens":2},"output_tokens_details":{"reasoning_tokens":3}}}}),
        ],
        false,
    )
}

async fn completions(
    State(fixture): State<Fixture>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    assert!(!headers.contains_key(header::AUTHORIZATION));
    fixture.seen.send(body).unwrap();
    stream_response(
        &[
            json!({"id":"rust-chat","model":"rust-compatible","choices":[{"delta":{"reasoning_content":"rust think","content":"rust answer","tool_calls":[{"index":0,"id":"rust-tool","function":{"name":"rust_tool","arguments":"{\"command\":"}}]}}]}),
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"rust\"}"}}]}}]}),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":8,"completion_tokens":9,"prompt_tokens_details":{"cached_tokens":3},"completion_tokens_details":{"reasoning_tokens":4}}}),
        ],
        true,
    )
}

async fn serve() -> (String, mpsc::UnboundedReceiver<Value>, JoinHandle<()>) {
    let (observed, received) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/v1/responses", post(responses))
        .route("/v1/chat/completions", post(completions))
        .with_state(Fixture {
            seen: observed,
            retries: Arc::new(AtomicUsize::new(0)),
        });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (endpoint, received, server)
}

fn message(text: &str) -> Message {
    Message {
        role: Role::User,
        content: Content::Text(text.to_owned()),
        reasoning: None,
    }
}

fn input(model: &str) -> Chat {
    Chat {
        messages: vec![message("rust-test prompt")],
        model: Some(model.to_owned()),
        ..Chat::default()
    }
}

fn provider(url: String, key: Option<&str>, api: Option<Api>) -> OpenAi {
    OpenAi::new(
        key,
        Options {
            base_url: url,
            api,
            timeout: Duration::from_secs(8),
            native_quota_semantics: Some(true),
            ..Options::default()
        },
    )
    .unwrap()
}

#[tokio::test]
async fn responses_streams_retry_tool_replay_usage_and_identity() {
    let (url, mut observed, server) = serve().await;
    let ai = provider(url, Some("rust-openai-local-fixture"), Some(Api::Responses));
    let mut params = input("rust-openai");
    params.system = Some("rust developer".to_owned());
    params.request_id = Some("rust-our-request".to_owned());
    params.end_user_id = Some("rust-user".to_owned());
    params.thinking = Some(Thinking {
        budget_tokens: 300,
        effort: Some("low".to_owned()),
    });
    params.tool_choice = ToolChoice::Named("rust_tool".to_owned());
    params.tools.push(Tool {
        name: "rust_tool".to_owned(),
        description: "Fixture".to_owned(),
        input_schema: json!({"type":"object"}),
    });
    params.extra_body.insert("store".to_owned(), true.into());
    params
        .extra_body
        .insert("model".to_owned(), "rust-wrong".into());
    let events = ai
        .chat(params)
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    let first = observed.try_recv().unwrap();
    assert_eq!(observed.try_recv().unwrap(), first);
    assert_eq!(
        first["input"][0],
        json!({"role":"developer","content":"rust developer"})
    );
    assert_eq!(first["store"], false);
    assert_eq!(first["model"], "rust-openai");
    assert_eq!(first["reasoning"]["effort"], "low");
    assert_eq!(first["include"], json!(["reasoning.encrypted_content"]));
    assert_eq!(
        first["tool_choice"],
        json!({"type":"function","name":"rust_tool"})
    );
    assert_eq!(first["safety_identifier"], "rust-user");
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::Text {content} if content == "rust 🦀"))
    );
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::ToolInputDelta { chars: 2, .. }))
    );
    assert!(events.iter().any(
        |event| matches!(event, Event::Usage {usage} if usage.web_search_requests == Some(1))
    ));
    let signed = events
        .iter()
        .find_map(|event| match event {
            Event::ToolUse {
                id,
                input,
                signature,
                ..
            } if id == "rust-call" && input == &json!({"x":1}) => signature.clone(),
            _ => None,
        })
        .unwrap();
    let Event::Done {
        usage,
        provider: Some(meta),
    } = events.last().unwrap()
    else {
        panic!("expected final usage");
    };
    assert_eq!(
        (
            usage.input_tokens,
            usage.output_tokens,
            usage.reasoning_output_tokens,
            usage.cache_read_input_tokens,
            usage.cache_creation_input_tokens
        ),
        (8, 5, Some(3), Some(10), Some(2))
    );
    assert_eq!(meta.response_id.as_deref(), Some("rust-response"));
    assert_eq!(meta.trace_id.as_deref(), Some("rust-upstream-trace"));

    let mut next = input("rust-nonstream");
    next.stream = false;
    next.messages.push(Message {
        role: Role::Assistant,
        reasoning: None,
        content: Content::Blocks(vec![Block::ToolUse {
            id: "rust-call".to_owned(),
            name: "rust_tool".to_owned(),
            input: json!({"x":1}),
            signature: Some(signed),
        }]),
    });
    next.messages.push(Message {
        role: Role::User,
        reasoning: None,
        content: Content::Blocks(vec![Block::ToolResult {
            tool_use_id: "rust-call".to_owned(),
            content: json!({"result":"rust sample"}),
        }]),
    });
    let events = ai
        .chat(next)
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    let wire = observed.try_recv().unwrap();
    assert_eq!(wire["input"][1]["type"], "web_search_call");
    assert_eq!(wire["input"][2]["type"], "function_call");
    assert_eq!(wire["input"][3]["type"], "function_call_output");
    assert_eq!(wire["input"][3]["output"], "{\"result\":\"rust sample\"}");
    assert!(matches!(events.first(), Some(Event::Text { content }) if content == "rust complete"));
    assert!(matches!(events.last(), Some(Event::Done { usage, .. }) if usage.input_tokens == 4));
    server.abort();
}

#[tokio::test]
async fn chat_completions_compatible_stream_assembles_tools_and_counts() {
    let (url, mut observed, server) = serve().await;
    let ai = provider(url, None, None);
    let mut params = input("rust-compatible");
    params.messages.push(Message {
        role: Role::User,
        reasoning: None,
        content: Content::Blocks(vec![
            Block::ToolResult {
                tool_use_id: "rust-prior".to_owned(),
                content: "rust-result".into(),
            },
            Block::Image {
                media_type: "image/png".to_owned(),
                data: "AAAA".to_owned(),
            },
        ]),
    });
    let events = ai
        .chat(params)
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    let wire = observed.try_recv().unwrap();
    assert_eq!(wire["max_completion_tokens"], 4096);
    assert_eq!(wire["stream_options"]["include_usage"], true);
    assert_eq!(
        wire["messages"][1],
        json!({"role":"tool","tool_call_id":"rust-prior","content":"rust-result"})
    );
    assert_eq!(
        wire["messages"][2]["content"][0]["image_url"]["url"],
        "data:image/png;base64,AAAA"
    );
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::Thinking{content} if content == "rust think"))
    );
    assert!(events.iter().any(
        |event| matches!(event, Event::ToolUse{input, ..} if input == &json!({"command":"rust"}))
    ));
    assert!(
        matches!(events.last(), Some(Event::Done {usage, ..}) if usage.input_tokens == 5 && usage.output_tokens == 9 && usage.reasoning_output_tokens == Some(4))
    );
    server.abort();
}

#[tokio::test]
async fn openai_rejects_foreign_truncated_or_failed_streams_and_cancels_backoff() {
    let (url, mut observed, server) = serve().await;
    let ai = provider(url, Some("rust-openai-local-fixture"), Some(Api::Responses));
    for model in [
        "rust-foreign",
        "rust-truncated",
        "rust-provider-error",
        "rust-quota",
    ] {
        let events = ai
            .chat(input(model))
            .map(|event| event.unwrap())
            .collect::<Vec<_>>()
            .await;
        assert!(
            matches!(events.last(), Some(Event::Error { error_key: Some(key), message }) if key == "ai.error.apiError" && !message.contains("rust-sensitive"))
        );
        assert!(!events.iter().any(|event| matches!(event, Event::Done { .. }) || matches!(event, Event::Text { content } if content == "rust-foreign-private-text")));
        assert_eq!(observed.try_recv().unwrap()["model"], model);
        assert!(observed.try_recv().is_err());
    }
    let params = input("rust-backoff");
    let cancellation = params.cancellation.clone();
    let mut chat = ai.chat(params);
    let observe_then_cancel = async {
        assert_eq!(observed.recv().await.unwrap()["model"], "rust-backoff");
        cancellation.cancel();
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
#[ignore = "requires configured OpenAI credentials"]
async fn openai_live_responses_stream_reports_text_and_usage() {
    let provider =
        OpenAi::from_env().unwrap_or_else(|_| panic!("OpenAI configuration unavailable"));
    let params = Chat {
        messages: vec![message("Rust fixture. Reply with exactly the word rust.")],
        model: Some("gpt-4o-mini".to_owned()),
        max_tokens: Some(32),
        request_id: Some(format!("rust-openai-{}", uuid::Uuid::new_v4())),
        ..Chat::default()
    };
    let mut events = provider.chat(params);
    let mut text = String::new();
    let mut terminal = false;
    while let Some(event) = events.next().await {
        match event {
            Ok(Event::Text { content }) => text.push_str(&content),
            Ok(Event::Done { usage, .. }) => {
                terminal = usage.input_tokens > 0 && usage.output_tokens > 0
            }
            Ok(Event::Error { .. }) | Err(_) => panic!("OpenAI live stream returned an error"),
            _ => {}
        }
    }
    assert!(
        terminal && text.to_ascii_lowercase().contains("rust"),
        "missing live text or usage"
    );
}

#[tokio::test]
async fn openai_registers_secrets_observes_rate_limits_and_classifies_stream_and_http_errors() {
    use std::sync::Mutex;

    use molecule_api::ai::RateLimitEvent;
    use molecule_api::secrets::Definitions;

    let definitions = Definitions::default();
    OpenAi::register_secrets(&definitions);
    let def = definitions.get("OPENAI_API_KEY").unwrap();
    assert!(def.required);
    assert_eq!(
        def.help_url.as_deref(),
        Some("https://platform.openai.com/api-keys")
    );

    let app = Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            match body["model"].as_str().unwrap_or_default() {
                "rust-rate" => (
                    StatusCode::TOO_MANY_REQUESTS,
                    [(header::RETRY_AFTER, "0")],
                    Json(json!({"error":{"type":"rate_limit_error","message":"slow down"}})),
                )
                    .into_response(),
                "rust-context" => (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":{"message":"maximum context length exceeded"}})),
                )
                    .into_response(),
                "rust-bad-req" => (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":{"message":"invalid parameter"}})),
                )
                    .into_response(),
                "rust-stream-capacity" => stream_response(
                    &[json!({"error":{"code":529,"message":"upstream capacity exhausted"}})],
                    false,
                ),
                "rust-stream-rate" => stream_response(
                    &[json!({"error":{"type":"upstream","message":"hit rate limit 429"}})],
                    false,
                ),
                _ => (StatusCode::UNAUTHORIZED, Json(json!({}))).into_response(),
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let reports = Arc::new(Mutex::new(Vec::<RateLimitEvent>::new()));
    let captured = reports.clone();
    let ai = provider(endpoint, Some("rust-openai-local-fixture"), None).with_rate_limit_observer(
        Arc::new(move |event| captured.lock().unwrap().push(event.clone())),
    );

    for (model, expected) in [
        (
            "rust-rate",
            "AI rate limit exceeded. Please try again shortly.",
        ),
        (
            "rust-context",
            "Conversation too long for the model's context window.",
        ),
        (
            "rust-bad-req",
            "AI request was invalid — check the model and request parameters.",
        ),
        (
            "rust-stream-capacity",
            "AI service is temporarily overloaded. Please try again in a moment.",
        ),
        (
            "rust-stream-rate",
            "AI rate limit exceeded. Please try again shortly.",
        ),
        ("rust-unauth", "AI service configuration error."),
    ] {
        let events = ai
            .chat(input(model))
            .map(|event| event.unwrap())
            .collect::<Vec<_>>()
            .await;
        assert!(
            matches!(events.last(), Some(Event::Error { message, .. }) if message == expected)
                && !events
                    .iter()
                    .any(|event| matches!(event, Event::Done { .. })),
            "unexpected events for {model}: {}",
            serde_json::to_string(&events).unwrap()
        );
    }

    let reports = reports.lock().unwrap();
    assert_eq!(reports.len(), 4);
    assert!(reports[0].will_retry);
    assert!(!reports[3].will_retry);
    assert_eq!(reports[0].provider, "openai");
    assert_eq!(reports[0].status, 429);
    server.abort();
}
