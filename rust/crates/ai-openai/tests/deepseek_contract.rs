use std::collections::BTreeMap;
use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router, routing::post};
use futures_util::{StreamExt, stream};
use molecule_api::ai::{
    AiProvider, Chat, Content, Event, ImageInputSize, Message, Role, ServerTool,
    StreamStallCallback, StreamStallPhase, Thinking, Tool, ToolChoice, estimate_image_input_tokens,
};
use molecule_api::secrets::Definitions;
use molecule_api_ai_openai::{DeepSeek, DeepSeekOptions, register_deepseek_definitions};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use uuid::Uuid;

#[test]
fn deepseek_registers_an_actionable_value_free_credential_definition() {
    let definitions = Definitions::default();
    register_deepseek_definitions(&definitions);
    let definition = definitions.get("DEEPSEEK_API_KEY").unwrap();
    assert!(definition.required);
    assert_eq!(
        definition.description,
        "DeepSeek API key — Create an API key on the DeepSeek open platform."
    );
    assert_eq!(
        definition.help_url.as_deref(),
        Some("https://platform.deepseek.com/api_keys")
    );
    assert_eq!(definition.example.as_deref(), Some("sk-..."));
    assert!(definition.default.is_none());
    let error = DeepSeek::new(None, DeepSeekOptions::default())
        .err()
        .unwrap();
    assert!(error.to_string().contains("DEEPSEEK_API_KEY is not set"));
}

#[test]
fn deepseek_prices_supported_images_only_on_native_endpoints_after_alias_resolution() {
    let make = |base: &str, path: &str| {
        DeepSeek::new(
            Some("rust-deepseek-fixture"),
            DeepSeekOptions {
                base_url: base.to_owned(),
                completions_path: path.to_owned(),
                model_map: BTreeMap::from([
                    (
                        "rust-vision".to_owned(),
                        "deepseek-v4-flash-vision-exp".to_owned(),
                    ),
                    ("deepseek-flash".to_owned(), "rust-nonvision".to_owned()),
                ]),
                ..DeepSeekOptions::default()
            },
        )
        .unwrap()
    };
    let estimate = |provider: &DeepSeek, model: &str, media_type: &str| {
        estimate_image_input_tokens(Some(provider), ImageInputSize { model, media_type })
            .upper_bound_tokens()
    };
    for (base, path) in [
        ("https://api.deepseek.com", "/v1/chat/completions"),
        ("https://api.deepseek.com:443", "/chat/completions"),
        ("https://api.deepseek.com/v1", "/chat/completions"),
        ("https://api.deepseek.com/v1/", "chat/completions"),
    ] {
        let provider = make(base, path);
        for media_type in ["image/JPEG", "image/PNG", "image/GIF", "image/WEBP"] {
            assert_eq!(estimate(&provider, "rust-vision", media_type), Some(1024.0));
        }
        assert_eq!(
            estimate(&provider, "deepseek-v4-flash-vision-exp", "image/png"),
            Some(1024.0)
        );
        assert_eq!(estimate(&provider, "deepseek-flash", "image/png"), None);
        assert_eq!(estimate(&provider, "rust-vision", "image/bmp"), None);
        assert_eq!(
            estimate(&provider, "rust-vision", "image/png; charset=utf-8"),
            None
        );
    }
    for (base, path) in [
        ("https://api.deepseek.com/", "/v1/chat/completions"),
        ("https://api.deepseek.com", "/v1/chat/completions/"),
        ("https://api.deepseek.com.", "/v1/chat/completions"),
        ("https://api.deepseek.com:444", "/v1/chat/completions"),
        ("https://api.deepseek.com", "/special/chat/completions"),
        (
            "https://api.deepseek.com.example.org",
            "/v1/chat/completions",
        ),
        ("http://127.0.0.1:40127", "/v1/chat/completions"),
    ] {
        assert_eq!(
            estimate(&make(base, path), "rust-vision", "image/png"),
            None
        );
    }
}

#[derive(Clone)]
struct Fixture {
    requests: mpsc::UnboundedSender<Value>,
    attempts: Arc<AtomicUsize>,
}

fn sse(body: impl Into<Bytes>, stall: bool) -> Response {
    let body = body.into();
    let first = stream::once(async move { Ok::<_, Infallible>(body) });
    let body = if stall {
        Body::from_stream(first.chain(stream::pending()))
    } else {
        Body::from_stream(first)
    };
    Response::builder()
        .header(header::CONTENT_TYPE, "text/event-stream")
        .body(body)
        .unwrap()
}

fn rejection(status: StatusCode, reason: &str) -> Response {
    (status, Json(json!({"error":{"message":reason}}))).into_response()
}

async fn reply(
    State(fixture): State<Fixture>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-deepseek-fixture"
    );
    let model = body["model"].as_str().unwrap().to_owned();
    if model == "rust-preserve-slashes" {
        assert_eq!(uri.path(), "/proxy//chat/completions/");
    }
    fixture.requests.send(body).unwrap();
    if let Some(kind) = model.strip_prefix("rust-stream-error-") {
        let error = match kind {
            "rate" => json!({"type":"rate_limit_error","message":"insufficient balance"}),
            "auth" => json!({"code":401,"message":"rust private credential details"}),
            "context" => json!({"message":"context window too long"}),
            "credit" => json!({"message":"insufficient balance"}),
            "overload" | "foreign" => json!({"code":502,"message":"rust private outage details"}),
            _ => json!({"message":"rust private unclassified failure"}),
        };
        let mut frame = json!({"error":error});
        if kind == "foreign" {
            frame["request_id"] = json!("rust-unrelated-request");
        }
        return sse(
            format!(
                "data: {{\"choices\":[{{\"delta\":{{\"content\":\"rust initial\"}}}}]}}\n\ndata: {frame}\n\ndata: {{\"choices\":[{{\"delta\":{{\"content\":\"rust discarded\"}},\"finish_reason\":\"stop\"}}]}}\n\ndata: [DONE]\n\n"
            ),
            false,
        );
    }
    if let Some(kind) = model.strip_prefix("rust-usage-snapshot-") {
        let initial = json!({"choices":[{"delta":{"content":"rust partial"}}],"usage":{
            "prompt_tokens":10,"prompt_tokens_details":{"cached_tokens":4},
            "completion_tokens_details":{"reasoning_tokens":9}
        }});
        let (cache, reasoning) = match kind {
            "reset" => (
                json!({"cached_tokens":null}),
                json!({"reasoning_tokens":null}),
            ),
            "zero" => (json!({"cached_tokens":0}), json!({"reasoning_tokens":0})),
            _ => (json!({}), json!({})),
        };
        let finish = json!({"choices":[{"finish_reason":"stop"}],"usage":{
            "completion_tokens":7,"prompt_tokens_details":cache,"completion_tokens_details":reasoning
        }});
        return sse(
            format!("data: {initial}\n\ndata: {finish}\n\ndata: [DONE]\n\n"),
            false,
        );
    }
    match model.as_str() {
        "rust-provider-wait" if fixture.attempts.fetch_add(1, Ordering::Relaxed) == 0 => (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "0")],
            Json(json!({"error":{"type":"rate_limited","message":"rust-wire-private-fixture"}})),
        )
            .into_response(),
        "rust-credit-wait" if fixture.attempts.fetch_add(1, Ordering::Relaxed) == 0 => (
            StatusCode::PAYMENT_REQUIRED,
            [(header::RETRY_AFTER, "0")],
            Json(json!({"error":{"message":"no credit"}})),
        )
            .into_response(),
        "rust-credit-disabled" => (
            StatusCode::PAYMENT_REQUIRED,
            Json(json!({"error":{"message":"no credit"}})),
        )
            .into_response(),
        "rust-always-rate-limits" => (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "0")],
            Json(json!({"error":{"message":"rate limit"}})),
        )
            .into_response(),
        "rust-rate-date" => (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "Tue, 01 Jan 2030 00:00:00 GMT")],
            Json(json!({"error":{"type":"rate_limited"}})),
        ).into_response(),
        "rust-provider-rejection" => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({"error":{"message":format!("rust-wire-private-fixture {}", "x".repeat(700))}})),
        )
            .into_response(),
        "rust-auth-rejection" => rejection(StatusCode::UNAUTHORIZED, "rust refused credentials"),
        "rust-context-rejection" => rejection(StatusCode::BAD_REQUEST, "Context model length exceeded"),
        "rust-request-rejection" => rejection(StatusCode::BAD_REQUEST, "invalid request field"),
        "rust-credit-rejection" => rejection(StatusCode::BAD_REQUEST, "Insufficient balance"),
        "rust-outage-rejection" => rejection(StatusCode::GATEWAY_TIMEOUT, "gateway stopped"),
        "rust-nonstream-length" => Json(
            json!({"choices":[{"message":{"content":"rust partial"},"finish_reason":"length"}]}),
        )
        .into_response(),
        "rust-nonstream-missing-finish" => Json(
            json!({"choices":[{"message":{"content":"rust partial"}}]}),
        ).into_response(),
        "rust-nonstream-empty-tools" => Json(
            json!({"choices":[{"message":{"content":"rust partial"},"finish_reason":"tool_calls"}]}),
        ).into_response(),
        "rust-nonstream-invalid-tools" => Json(json!({"choices":[{
            "message":{"content":"rust partial","tool_calls":[
                {"id":"rust-valid","function":{"name":"rust_tool","arguments":"{}"}},
                {"id":"rust-invalid","function":{"name":"rust_tool","arguments":"[]"}}
            ]},"finish_reason":"tool_calls"
        }]})).into_response(),
        "rust-nonstream-success" => Json(json!({"choices":[{
            "message":{"content":"rust partial","reasoning_content":"rust thought","tool_calls":[
                {"id":"rust-valid","function":{"name":"rust_tool","arguments":"{\"city\":\"Tallinn\"}"}}
            ]},"finish_reason":"tool_calls"
        }], "usage":{"prompt_tokens":10,"prompt_cache_hit_tokens":8,"completion_tokens":7,"completion_tokens_details":{"reasoning_tokens":5}}})).into_response(),
        "rust-timeout" if fixture.attempts.fetch_add(1, Ordering::Relaxed) == 0 => {
            sse(": prefill keepalive\n\n", true)
        }
        "rust-slow-headers" if fixture.attempts.fetch_add(1, Ordering::Relaxed) == 0 => {
            tokio::time::sleep(Duration::from_secs(2)).await;
            sse("data: [DONE]\n\n", false)
        }
        "rust-after-content" => sse(
            "data: {\"choices\":[{\"delta\":{\"content\":\"rust initial\"}}]}\n\n",
            true,
        ),
        "rust-length" => sse(
            "data: {\"choices\":[{\"delta\":{\"content\":\"rust partial\"},\"finish_reason\":\"length\"}]}\n\ndata: [DONE]\n\n",
            false,
        ),
        "rust-invalid-tool" => sse(
            concat!(
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"rust-call\",\"function\":{\"name\":\"rust_tool\",\"arguments\":\"[]\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
                "data: [DONE]\n\n",
            ),
            false,
        ),
        _ => sse(
            concat!(
                "data: {\"id\":\"rust-message\",\"model\":\"rust-upstream\",\"choices\":[{\"delta\":{\"reasoning_content\":\"rust thought\",\"content\":\"rust answer\"}}],\"usage\":{\"prompt_tokens\":10,\"prompt_cache_hit_tokens\":6,\"prompt_cache_miss_tokens\":4}}\n\n",
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"completion_tokens\":5,\"server_tool_use\":{\"tool_search\":2},\"completion_tokens_details\":{\"reasoning_tokens\":3}}}\n\n",
                "data: [DONE]\n\n",
            ),
            false,
        ),
    }
}

#[tokio::test]
async fn deepseek_stream_errors_keep_partial_output_and_stop_before_done() {
    let (url, mut requests, server) = serve().await;
    let provider = provider(url);
    let cases = [
        ("rate", "AI rate limit exceeded. Please try again shortly."),
        (
            "auth",
            "AI service authentication/configuration error — the API key was rejected.",
        ),
        (
            "context",
            "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
        ),
        (
            "credit",
            "AI service is unavailable — provider credit balance too low.",
        ),
        (
            "overload",
            "AI service is temporarily overloaded. Please try again in a moment.",
        ),
        ("unknown", "AI service error. Please try again."),
        ("foreign", "AI service error. Please try again."),
    ];
    for (kind, expected) in cases {
        let model = format!("rust-stream-error-{kind}");
        let events: Vec<_> = provider.chat(input(&model)).collect().await;
        assert!(
            matches!(
                events.as_slice(),
                [Ok(Event::Text { content }), Ok(Event::Error { message, error_key: Some(key) })]
                if content == "rust initial" && message == expected && key == "ai.error.apiError"
            ),
            "unexpected events for {kind}"
        );
        assert_eq!(requests.try_recv().unwrap()["model"], model);
        assert!(requests.try_recv().is_err());
    }
    server.abort();
}

#[tokio::test]
async fn deepseek_reports_the_scheduled_retry_without_provider_response_text() {
    let (base_url, mut requests, server) = serve().await;
    let provider = provider(base_url);
    let (observed, mut waits) = mpsc::unbounded_channel();
    let mut events = provider.chat(Chat {
        model: Some("rust-provider-wait".into()),
        on_provider_wait: Some(Arc::new(move |event| {
            observed.send(event.clone()).unwrap();
        })),
        ..Chat::default()
    });
    let events: Vec<_> = events.by_ref().collect().await;
    assert_eq!(requests.try_recv().unwrap()["model"], "rust-provider-wait");
    assert_eq!(requests.try_recv().unwrap()["model"], "rust-provider-wait");
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Ok(Event::Done { .. })))
    );
    let wait = waits.try_recv().unwrap();
    assert!(wait.retry_in_ms < 256);
    let actual_delay = wait.retry_in_ms;
    assert_eq!(
        serde_json::to_value(&wait).unwrap(),
        json!({"provider":"deepseek","model":"rust-provider-wait","status":429,
               "attempt":1,"willRetry":true,"retryInMs":actual_delay,"retryAfterSeconds":0})
    );
    let diagnostic = wait.upstream_error.as_ref().unwrap();
    assert!(
        diagnostic
            .error_type
            .as_ref()
            .is_some_and(|value| value.expose() == "rate_limited")
    );
    assert!(
        diagnostic
            .message
            .as_ref()
            .is_some_and(|value| value.expose() == "rust-wire-private-fixture")
    );
    assert!(!format!("{wait:?}").contains("rust-wire-private-fixture"));
    assert!(waits.try_recv().is_err());
    assert!(
        !serde_json::to_string(&wait)
            .unwrap()
            .contains("rust-wire-private-fixture")
    );
    server.abort();
}

#[tokio::test]
async fn deepseek_uses_exponential_backoff_for_retry_dates_and_allows_callback_cancellation() {
    let (url, mut requests, server) = serve().await;
    let provider = provider(url);
    let mut chat = input("rust-rate-date");
    let cancel = chat.cancellation.clone();
    let (observe, mut observed) = mpsc::unbounded_channel();
    chat.on_provider_wait = Some(Arc::new(move |event| {
        observe.send(event.clone()).unwrap();
        cancel.cancel();
    }));
    let events = tokio::time::timeout(
        Duration::from_millis(800),
        provider.chat(chat).collect::<Vec<_>>(),
    )
    .await
    .expect("callback cancellation must interrupt the backoff");
    assert!(matches!(
        events.as_slice(),
        [Err(molecule_api::ai::ChatError::Cancelled)]
    ));
    let event = observed.try_recv().unwrap();
    assert_eq!(
        (
            event.attempt,
            event.status,
            event.will_retry,
            event.retry_after_seconds
        ),
        (1, 429, true, None)
    );
    assert!((1_000..1_500).contains(&event.retry_in_ms));
    assert_eq!(requests.try_recv().unwrap()["model"], "rust-rate-date");
    assert!(requests.try_recv().is_err());
    server.abort();
}

#[tokio::test]
async fn deepseek_retains_only_explicit_access_to_bounded_rejection_details() {
    let (base_url, mut requests, server) = serve().await;
    let provider = provider(base_url);
    let (observed, mut diagnostics) = mpsc::unbounded_channel();
    let events: Vec<_> = provider
        .chat(Chat {
            model: Some("rust-provider-rejection".into()),
            on_provider_http_error: Some(Arc::new(move |rejection| {
                observed.send(rejection.clone()).unwrap();
                panic!("rust-fixture telemetry failure");
            })),
            ..Chat::default()
        })
        .collect()
        .await;
    assert_eq!(
        requests.try_recv().unwrap()["model"],
        "rust-provider-rejection"
    );
    assert!(requests.try_recv().is_err());
    let rejection = diagnostics.try_recv().unwrap();
    assert_eq!(rejection.status, 422);
    assert!(!format!("{rejection:?}").contains("rust-wire-private-fixture"));
    let excerpt = rejection.detail.as_ref().expect("bounded diagnostic");
    assert!(excerpt.expose().starts_with("rust-wire-private-fixture "));
    assert_eq!(excerpt.expose().chars().count(), 500);
    assert!(
        matches!(events.as_slice(), [Ok(Event::Error { message, error_key: Some(key) })]
            if message == "AI service error (HTTP 422). Please try again." && key == "ai.error.apiError")
    );
    assert!(diagnostics.try_recv().is_err());
    server.abort();
}

#[tokio::test]
async fn deepseek_distinguishes_terminal_http_error_classes_without_revealing_details() {
    let (url, mut requests, server) = serve().await;
    let provider = provider(url);
    let cases = [
        (
            "rust-auth-rejection",
            "AI service configuration error (HTTP 401) — the API key was rejected.",
        ),
        (
            "rust-context-rejection",
            "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
        ),
        (
            "rust-request-rejection",
            "AI request was invalid — check the model and request parameters.",
        ),
        (
            "rust-credit-rejection",
            "AI service is unavailable — provider credit balance too low.",
        ),
        (
            "rust-outage-rejection",
            "AI service is temporarily overloaded. Please try again in a moment.",
        ),
    ];
    for (model, expected) in cases {
        let events: Vec<_> = provider.chat(input(model)).collect().await;
        assert!(
            matches!(events.as_slice(), [Ok(Event::Error { message, error_key: Some(key) })]
            if message == expected && key == "ai.error.apiError")
        );
        assert_eq!(requests.try_recv().unwrap()["model"], model);
        assert!(requests.try_recv().is_err());
    }
    server.abort();
}

async fn serve() -> (String, mpsc::UnboundedReceiver<Value>, JoinHandle<()>) {
    let (observed, requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/proxy/chat/completions", post(reply))
        .route("/proxy//chat/completions/", post(reply))
        .with_state(Fixture {
            requests: observed,
            attempts: Arc::new(AtomicUsize::new(0)),
        });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/proxy", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base_url, requests, server)
}

fn provider(base_url: String) -> DeepSeek {
    provider_with_observer(base_url, None)
}

fn provider_with_observer(
    base_url: String,
    on_stream_stall: Option<StreamStallCallback>,
) -> DeepSeek {
    DeepSeek::new(
        Some("rust-deepseek-fixture"),
        DeepSeekOptions {
            on_stream_stall,
            ..fixture_options(base_url)
        },
    )
    .unwrap()
}

fn fixture_options(base_url: String) -> DeepSeekOptions {
    DeepSeekOptions {
        base_url,
        completions_path: "/chat/completions".to_owned(),
        model_map: BTreeMap::from([("rust-canonical".to_owned(), "rust-upstream".to_owned())]),
        first_token_timeout: Duration::from_millis(200),
        stream_silence_timeout: Duration::from_millis(200),
        timeout: Duration::from_secs(8),
        ..DeepSeekOptions::default()
    }
}

fn input(model: &str) -> Chat {
    Chat {
        model: Some(model.to_owned()),
        messages: vec![Message {
            role: Role::User,
            reasoning: None,
            content: Content::Text("Rust fixture. Reply with exactly the word rust.".to_owned()),
        }],
        ..Chat::default()
    }
}

#[tokio::test]
async fn deepseek_observes_retry_exhaustion_and_waits_for_credit_only_when_enabled() {
    let (url, mut requests, server) = serve().await;
    let default_provider = provider(url.clone());
    let denied: Vec<_> = default_provider
        .chat(input("rust-credit-disabled"))
        .collect()
        .await;
    assert!(
        matches!(denied.as_slice(), [Ok(Event::Error { message, .. })] if message.contains("credit balance"))
    );
    assert_eq!(
        requests.try_recv().unwrap()["model"],
        "rust-credit-disabled"
    );
    assert!(requests.try_recv().is_err());

    let (observe_rate, mut rates) = mpsc::unbounded_channel();
    let (observe_wait, mut waits) = mpsc::unbounded_channel();
    let waiting_provider = DeepSeek::new(
        Some("rust-deepseek-fixture"),
        DeepSeekOptions {
            on_rate_limit: Some(Arc::new(move |event| {
                observe_rate.send(event.clone()).unwrap()
            })),
            wait_for_credit: true,
            ..fixture_options(url)
        },
    )
    .unwrap();
    for model in ["rust-credit-wait", "rust-always-rate-limits"] {
        let observed = observe_wait.clone();
        let events: Vec<_> = waiting_provider
            .chat(Chat {
                on_provider_wait: Some(Arc::new(move |event| {
                    observed.send(event.clone()).unwrap()
                })),
                ..input(model)
            })
            .collect()
            .await;
        let first = requests.try_recv().unwrap();
        assert_eq!(first["model"], model);
        assert_eq!(requests.try_recv().unwrap(), first);
        if model == "rust-credit-wait" {
            assert!(matches!(events.last(), Some(Ok(Event::Done { .. }))));
            assert!(requests.try_recv().is_err());
            let rate = rates.try_recv().unwrap();
            assert_eq!((rate.status, rate.attempt, rate.will_retry), (402, 1, true));
            assert_eq!(
                serde_json::to_value(waits.try_recv().unwrap()).unwrap(),
                serde_json::to_value(rate).unwrap()
            );
        } else {
            assert!(
                matches!(events.as_slice(), [Ok(Event::Error { message, .. })] if message.contains("rate limit"))
            );
            assert_eq!(requests.try_recv().unwrap(), first);
            assert_eq!(requests.try_recv().unwrap(), first);
            assert!(requests.try_recv().is_err());
            for attempt in 1..=4 {
                let rate = rates.try_recv().unwrap();
                assert_eq!(
                    (rate.status, rate.attempt, rate.will_retry),
                    (429, attempt, attempt < 4)
                );
                if rate.will_retry {
                    assert_eq!(
                        serde_json::to_value(waits.try_recv().unwrap()).unwrap(),
                        serde_json::to_value(rate).unwrap()
                    );
                } else {
                    assert_eq!(rate.retry_in_ms, 0);
                }
            }
        }
        assert!(rates.try_recv().is_err() && waits.try_recv().is_err());
    }
    server.abort();
}

#[tokio::test]
async fn deepseek_usage_snapshots_distinguish_omitted_null_and_zero_counters() {
    let (url, mut requests, server) = serve().await;
    let provider = provider(url);
    for (kind, cached, reasoning) in [
        ("retain", 4, Some(9)),
        ("reset", 0, None),
        ("zero", 0, Some(0)),
    ] {
        let model = format!("rust-usage-snapshot-{kind}");
        let events = provider.chat(input(&model)).collect::<Vec<_>>().await;
        assert!(matches!(events.last(), Some(Ok(Event::Done{usage,..}))
            if usage.input_tokens == 10-cached && usage.cache_read_input_tokens == Some(cached)
                && usage.reasoning_output_tokens == reasoning && usage.output_tokens == 7));
        assert_eq!(requests.try_recv().unwrap()["model"], model);
    }
    assert!(requests.try_recv().is_err());
    server.abort();
}

#[tokio::test]
async fn deepseek_projects_native_search_tools_and_keeps_the_usage_split() {
    let (url, mut requests, server) = serve().await;
    let provider = provider(url);
    let search = ServerTool {
        kind: "web_search".into(),
        name: "rust-search".into(),
        options: serde_json::Map::from_iter([("limit".into(), 2.into())]),
    };
    let function = Tool {
        name: "rust_lookup".into(),
        description: "Read the synthetic fixture".into(),
        input_schema: json!({"type":"object"}),
    };
    for (use_function, use_thinking) in [(false, false), (true, false), (true, true)] {
        let events: Vec<_> = provider
            .chat(Chat {
                tools: use_function.then(|| function.clone()).into_iter().collect(),
                server_tools: vec![search.clone()],
                tool_choice: ToolChoice::Required,
                thinking: use_thinking.then_some(Thinking {
                    budget_tokens: 12_000,
                    effort: None,
                }),
                temperature: Some(0.3),
                stop: std::iter::once(String::new())
                    .chain((0..19).map(|index| format!("rust-stop-{index}")))
                    .collect(),
                ..input("rust-native-search")
            })
            .collect()
            .await;
        let request = requests.try_recv().unwrap();
        assert_eq!(request["stop"].as_array().unwrap().len(), 16);
        assert_eq!(request["stop"][0], "rust-stop-0");
        assert_eq!(request["stop"][15], "rust-stop-15");
        let tools = request["tools"].as_array().unwrap();
        assert_eq!(
            tools.iter().any(|tool| tool["type"] == "function"),
            use_function
        );
        assert_eq!(
            tools
                .iter()
                .find(|tool| tool["type"] == "deepseek_web_search"),
            (!use_function || use_thinking)
                .then_some(&json!({"type":"deepseek_web_search","limit":2}))
        );
        assert_eq!(
            request.get("tool_choice"),
            (use_function && !use_thinking).then_some(&json!("required"))
        );
        assert_eq!(
            request.get("temperature"),
            (!use_thinking).then_some(&json!(0.3))
        );
        assert_eq!(
            request.get("reasoning_effort"),
            use_thinking.then_some(&json!("max"))
        );
        assert!(
            events
                .iter()
                .any(|event| matches!(event, Ok(Event::Done { usage, .. })
            if usage.web_search_requests==Some(2) && usage.cache_read_input_tokens==Some(6)))
        );
    }
    server.abort();
}

#[tokio::test]
async fn deepseek_wire_preserves_model_alias_reasoning_history_and_native_usage() {
    let (url, mut observed, server) = serve().await;
    let provider = provider(url);
    let mut chat = input("rust-canonical");
    chat.messages.push(Message {
        role: Role::Assistant,
        reasoning: Some("rust prior reasoning".to_owned()),
        content: Content::Text("rust prior answer".to_owned()),
    });
    chat.thinking = Some(Thinking {
        budget_tokens: 12_000,
        effort: None,
    });
    chat.tool_choice = ToolChoice::Required;
    chat.tools.push(Tool {
        name: "rust_tool".to_owned(),
        description: "fixture".to_owned(),
        input_schema: json!({"type":"object"}),
    });
    chat.stop = (0..20).map(|index| format!("rust-stop-{index}")).collect();
    chat.end_user_id = Some("rust-user".to_owned());
    let events = provider
        .chat(chat)
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    let input = observed.try_recv().unwrap();
    assert_eq!(input["model"], "rust-upstream");
    assert_eq!(input["max_tokens"], 4096);
    assert_eq!(input["thinking"]["type"], "enabled");
    assert_eq!(input["reasoning_effort"], "max");
    assert_eq!(
        input["messages"][1]["reasoning_content"],
        "rust prior reasoning"
    );
    assert_eq!(input["user"], "rust-user");
    assert!(input.get("tool_choice").is_none());
    assert_eq!(input["stop"].as_array().unwrap().len(), 16);
    assert!(
        matches!(events.last(), Some(Event::Done{usage, ..}) if usage.input_tokens == 4 && usage.output_tokens == 5 && usage.reasoning_output_tokens == Some(3) && usage.cache_read_input_tokens == Some(6) && usage.web_search_requests == Some(2))
    );
    server.abort();
}

#[tokio::test]
async fn deepseek_retries_prefill_stalls_and_refuses_incomplete_or_invalid_outputs() {
    let (url, mut observed, server) = serve().await;
    let (emit_stall, mut stalls) = mpsc::unbounded_channel();
    let provider = provider_with_observer(
        url,
        Some(Arc::new(move |event| {
            emit_stall.send(event.clone()).unwrap()
        })),
    );
    let events = provider
        .chat(input("rust-timeout"))
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    assert_eq!(observed.try_recv().unwrap()["model"], "rust-timeout");
    assert_eq!(observed.try_recv().unwrap()["model"], "rust-timeout");
    assert!(matches!(events.last(), Some(Event::Done { .. })));
    let before = stalls.try_recv().unwrap();
    assert_eq!(before.provider, "deepseek");
    assert_eq!(before.model, "rust-timeout");
    assert_eq!(before.phase, StreamStallPhase::BeforeContent);
    assert_eq!(before.attempt, 1);
    assert!(before.will_retry);
    assert!(before.stall_ms >= 200);
    assert_eq!(before.streamed_chars, 0);
    assert!(before.keep_alives >= 1);

    for model in ["rust-after-content", "rust-length", "rust-invalid-tool"] {
        let events = provider
            .chat(input(model))
            .map(|event| event.unwrap())
            .collect::<Vec<_>>()
            .await;
        assert_eq!(observed.try_recv().unwrap()["model"], model);
        assert!(observed.try_recv().is_err());
        assert!(
            matches!(events.last(), Some(Event::Error{error_key:Some(key), ..}) if key == "ai.error.apiError")
        );
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, Event::ToolUse { .. } | Event::Done { .. }))
        );
    }
    let after = stalls.try_recv().unwrap();
    assert_eq!(after.model, "rust-after-content");
    assert_eq!(after.phase, StreamStallPhase::AfterContent);
    assert_eq!(after.attempt, 1);
    assert!(!after.will_retry);
    assert!(after.stall_ms >= 200);
    assert_eq!(after.streamed_chars, 12);
    assert!(stalls.try_recv().is_err());
    server.abort();
}

#[tokio::test]
async fn deepseek_nonstreaming_validates_terminal_tools_and_preserves_partial_text() {
    let (url, mut requests, server) = serve().await;
    let provider = provider(url);
    for (kind, detail) in [
        ("length", "output token limit"),
        ("missing-finish", "ended before completion"),
        ("empty-tools", "AI service error"),
        ("invalid-tools", "AI service error"),
    ] {
        let model = format!("rust-nonstream-{kind}");
        let events: Vec<_> = provider
            .chat(Chat {
                stream: false,
                ..input(&model)
            })
            .collect()
            .await;
        assert!(
            matches!(events.as_slice(), [Ok(Event::Text { content }), Ok(Event::Error { message, error_key: Some(key) })]
            if content == "rust partial" && message.contains(detail) && key == "ai.error.apiError")
        );
        assert_eq!(requests.try_recv().unwrap()["model"], model);
    }
    let events: Vec<_> = provider
        .chat(Chat {
            stream: false,
            ..input("rust-nonstream-success")
        })
        .collect()
        .await;
    assert!(matches!(events.as_slice(), [
            Ok(Event::Thinking { content: reasoning }),
            Ok(Event::Text { content }),
            Ok(Event::ToolUse { id, name, input, .. }),
            Ok(Event::Done { usage, .. }),
        ] if reasoning == "rust thought" && content == "rust partial"
            && id == "rust-valid" && name == "rust_tool" && input == &json!({"city":"Tallinn"})
            && usage.input_tokens == 2 && usage.cache_read_input_tokens == Some(8)
            && usage.output_tokens == 7 && usage.reasoning_output_tokens == Some(5)));
    assert_eq!(
        requests.try_recv().unwrap()["model"],
        "rust-nonstream-success"
    );
    assert!(requests.try_recv().is_err());
    server.abort();
}

#[tokio::test]
async fn deepseek_preserves_the_configured_completion_path_on_the_wire() {
    let (url, mut requests, server) = serve().await;
    let provider = DeepSeek::new(
        Some("rust-deepseek-fixture"),
        DeepSeekOptions {
            base_url: format!("{url}/"),
            completions_path: "/chat/completions/".to_owned(),
            ..DeepSeekOptions::default()
        },
    )
    .unwrap();
    let events: Vec<_> = provider
        .chat(input("rust-preserve-slashes"))
        .collect()
        .await;
    assert!(
        matches!(events.last(), Some(Ok(Event::Done { provider: Some(meta), .. }))
        if meta.endpoint.as_deref() == Some(format!("{url}//chat/completions/").as_str()))
    );
    assert_eq!(
        requests.try_recv().unwrap()["model"],
        "rust-preserve-slashes"
    );
    assert!(requests.try_recv().is_err());
    server.abort();
}

#[tokio::test]
async fn deepseek_reports_preheader_stalls_with_no_observed_content() {
    let (url, mut requests, server) = serve().await;
    let (emit_stall, mut stalls) = mpsc::unbounded_channel();
    let provider = provider_with_observer(
        url,
        Some(Arc::new(move |event| {
            emit_stall.send(event.clone()).unwrap()
        })),
    );
    let events: Vec<_> = provider.chat(input("rust-slow-headers")).collect().await;
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Ok(Event::Done { .. })))
    );
    assert_eq!(requests.try_recv().unwrap()["model"], "rust-slow-headers");
    assert_eq!(requests.try_recv().unwrap()["model"], "rust-slow-headers");
    assert!(requests.try_recv().is_err());
    let wait = stalls.try_recv().unwrap();
    assert_eq!(wait.phase, StreamStallPhase::BeforeContent);
    assert_eq!((wait.attempt, wait.stall_ms), (1, 200));
    assert!(wait.will_retry);
    assert_eq!((wait.streamed_chars, wait.keep_alives), (0, 0));
    assert!(stalls.try_recv().is_err());
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured DeepSeek credentials for one small live chat request"]
async fn deepseek_live_chat_reports_text_and_native_usage() {
    let provider =
        DeepSeek::from_env().unwrap_or_else(|_| panic!("DeepSeek configuration unavailable"));
    let chat = Chat {
        max_tokens: Some(32),
        end_user_id: Some("rust-conformance".to_owned()),
        request_id: Some(format!("rust-deepseek-{}", Uuid::new_v4())),
        ..input("deepseek-flash")
    };
    let mut chat = provider.chat(chat);
    let mut text = String::new();
    let mut metered = false;
    while let Some(event) = chat.next().await {
        match event {
            Ok(Event::Text { content }) => text.push_str(&content),
            Ok(Event::Done { usage, .. }) => {
                metered = usage.input_tokens > 0 && usage.output_tokens > 0
            }
            Ok(Event::Error { .. }) | Err(_) => panic!("DeepSeek live stream returned an error"),
            _ => {}
        }
    }
    assert!(
        metered && text.to_ascii_lowercase().contains("rust"),
        "missing live text or usage"
    );
}
