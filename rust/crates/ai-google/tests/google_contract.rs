use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Json, Router};
use futures_util::StreamExt;
use molecule_api::ai::{
    AiProvider, Block, Chat, ChatError, Content, Event, Message, ProviderHttpRejection,
    RateLimitEvent, Role, ServerTool, Thinking, Tool, ToolChoice,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::Definitions;
use molecule_api_ai_google::{Google, Options};
use serde_json::{Map, Value, json};
use tokio::{net::TcpListener, sync::mpsc};
use uuid::Uuid;

fn chat(text: &str) -> Chat {
    Chat {
        request_id: Some(format!("rust-google-{}", Uuid::new_v4())),
        messages: vec![Message {
            role: Role::User,
            reasoning: None,
            content: Content::Text(text.to_owned()),
        }],
        end_user_id: Some("rust-conformance".to_owned()),
        ..Chat::default()
    }
}

fn search() -> ServerTool {
    ServerTool {
        kind: "google_search".to_owned(),
        name: "search".to_owned(),
        options: Map::new(),
    }
}

async fn reply(
    State(sender): State<mpsc::UnboundedSender<(Uri, HeaderMap, Value)>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> ([(&'static str, &'static str); 1], &'static str) {
    let failure = body["contents"][0]["parts"][0]["text"] == "rust-reject";
    sender.send((uri, headers, body)).unwrap();
    let response = if failure {
        "data: {\"error\":{\"status\":\"UNAVAILABLE\",\"message\":\"rust-redacted-upstream\"}}\n\n"
    } else {
        concat!(
            "data: {\"modelVersion\":\"rust-gemini-fixture\",\"responseId\":\"rust-reply\",\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"rust thinking\",\"thought\":true},{\"toolCall\":{\"toolType\":\"GOOGLE_SEARCH_WEB\",\"args\":{\"queries\":[\"rust one\",\"rust two\"]}}},{\"functionCall\":{\"name\":\"lookup\",\"args\":{}},\"thoughtSignature\":\"cnVzdA==\"}]}}]}\n\n",
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"rust answer\"}]},\"groundingMetadata\":{\"webSearchQueries\":[\"rust two\"]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":20,\"candidatesTokenCount\":6,\"cachedContentTokenCount\":5,\"thoughtsTokenCount\":7}}\n\n"
        )
    };
    ([("content-type", "text/event-stream")], response)
}

async fn collect(provider: &Google, chat: Chat) -> Vec<Event> {
    provider
        .chat(chat)
        .map(|event| event.unwrap())
        .collect()
        .await
}

#[tokio::test]
async fn gemini_replays_tool_signatures_and_accounts_for_search_thinking_and_cache() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route(
            "/v1beta/models/gemini-3.1-flash:streamGenerateContent",
            post(reply),
        )
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1beta", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Google::new(
        Some("rust-google-fixture"),
        Options {
            base_url,
            model: "gemini-3.1-flash".to_owned(),
            ..Options::default()
        },
    )
    .unwrap();
    let output = collect(
        &provider,
        Chat {
            stream: true,
            system: Some("rust system prompt".to_owned()),
            thinking: Some(Thinking {
                budget_tokens: 100,
                effort: Some("low".to_owned()),
            }),
            max_tokens: Some(256),
            extra_body: Map::from_iter([(
                "generationConfig".to_owned(),
                json!({"topP":0.7,"maxOutputTokens":1}),
            )]),
            server_tools: vec![
                search(),
                ServerTool {
                    kind: "rust-unknown-tool".to_owned(),
                    name: "unknown".to_owned(),
                    options: Map::new(),
                },
            ],
            tools: vec![Tool {
                name: "lookup".to_owned(),
                description: "Find value".to_owned(),
                input_schema: json!({"type":"object"}),
            }],
            tool_choice: ToolChoice::Named("lookup".to_owned()),
            messages: vec![
                Message {
                    role: Role::System,
                    reasoning: None,
                    content: Content::Text("rust instruction".to_owned()),
                },
                Message {
                    role: Role::Assistant,
                    reasoning: None,
                    content: Content::Blocks(vec![
                        Block::ToolUse {
                            id: "local-call".to_owned(),
                            name: "lookup".to_owned(),
                            input: json!({}),
                            signature: Some("openai-responses-items:v1:{}".to_owned()),
                        },
                        Block::ToolUse {
                            id: "other-call".to_owned(),
                            name: "lookup".to_owned(),
                            input: json!({}),
                            signature: Some("cnVzdA==".to_owned()),
                        },
                    ]),
                },
                Message {
                    role: Role::User,
                    reasoning: None,
                    content: Content::Blocks(vec![
                        Block::ToolResult {
                            tool_use_id: "local-call".to_owned(),
                            content: json!("rust tool reply"),
                        },
                        Block::Image {
                            media_type: "image/png".to_owned(),
                            data: "AAAA".to_owned(),
                        },
                    ]),
                },
            ],
            ..chat("rust test")
        },
    )
    .await;
    let (uri, headers, body) = requests.try_recv().unwrap();
    assert_eq!(uri.query(), Some("alt=sse"));
    assert_eq!(headers["x-goog-api-key"], "rust-google-fixture");
    assert!(body.get("user").is_none());
    assert_eq!(
        body["systemInstruction"]["parts"][0]["text"],
        "rust system prompt\n\nrust instruction"
    );
    assert_eq!(
        body["generationConfig"],
        json!({"topP":0.7,"maxOutputTokens":256,"thinkingConfig":{"includeThoughts":true,"thinkingLevel":"low"}})
    );
    assert_eq!(
        body["toolConfig"]["functionCallingConfig"]["allowedFunctionNames"],
        json!(["lookup"])
    );
    assert_eq!(body["toolConfig"]["includeServerSideToolInvocations"], true);
    assert_eq!(body["tools"].as_array().unwrap().len(), 2);
    assert_eq!(
        body["contents"][0]["parts"][0]["thoughtSignature"],
        "skip_thought_signature_validator"
    );
    assert_eq!(
        body["contents"][0]["parts"][1]["thoughtSignature"],
        "cnVzdA=="
    );
    assert_eq!(
        body["contents"][1]["parts"][0]["functionResponse"],
        json!({"name":"lookup","response":{"result":"rust tool reply"}})
    );
    assert_eq!(
        body["contents"][1]["parts"][1]["inlineData"]["mimeType"],
        "image/png"
    );
    assert!(output.iter().any(|event| matches!(event, Event::ToolUse {signature:Some(signature),..} if signature == "cnVzdA==")));
    assert!(
        matches!(output.last(), Some(Event::Done {usage,provider:Some(meta)}) if usage.input_tokens == 15 && usage.cache_read_input_tokens == Some(5) && usage.output_tokens == 13 && usage.metered_output_tokens == Some(6) && usage.web_search_requests == Some(2) && meta.response_id.as_deref() == Some("rust-reply"))
    );
    let failed = collect(
        &provider,
        Chat {
            stream: true,
            ..chat("rust-reject")
        },
    )
    .await;
    assert!(
        matches!(failed.as_slice(), [Event::Error {message,..}] if !message.contains("rust-redacted-upstream"))
    );
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured Google AI credentials for one small live chat request"]
async fn gemini_live_chat_reports_text_and_usage() {
    let provider =
        Google::from_env().unwrap_or_else(|_| panic!("Google AI configuration unavailable"));
    let output = collect(
        &provider,
        Chat {
            stream: true,
            max_tokens: Some(512),
            ..chat("Reply with the single word rust.")
        },
    )
    .await;
    assert!(output.iter().any(|event| matches!(event, Event::Text {content} if content.to_ascii_lowercase().contains("rust"))), "Google AI live chat produced no answer");
    assert!(
        matches!(output.last(), Some(Event::Done {usage,..}) if usage.input_tokens > 0 && usage.output_tokens > 0),
        "Google AI live chat did not report usage"
    );
}

#[tokio::test]
#[ignore = "requires configured Google AI credentials for one native public search"]
async fn gemini_live_search_reports_grounding_and_usage() {
    let provider =
        Google::from_env().unwrap_or_else(|_| panic!("Google AI configuration unavailable"));
    let output = collect(&provider, Chat {
        stream: true,
        model: Some("gemini-3.8-flash".to_owned()),
        max_tokens: Some(768),
        server_tools: vec![search()],
        ..chat("Use Google Search for the latest NASA public press release on its official website. Write the headline and source URL in one sentence.")
    }).await;
    assert!(
        output
            .iter()
            .any(|event| matches!(event, Event::Text {content} if !content.trim().is_empty())),
        "Google AI live search produced no answer"
    );
    assert!(
        matches!(output.last(), Some(Event::Done {usage,..}) if usage.input_tokens > 0 && usage.output_tokens > 0 && usage.web_search_requests.is_some_and(|count| count > 0)),
        "Google AI live search did not report grounding usage"
    );
}

#[tokio::test]
async fn gemini_registers_secrets_and_validates_configuration() {
    let definitions = Definitions::default();
    Google::register_secrets(&definitions);
    let definition = definitions
        .get("GOOGLE_AI_API_KEY")
        .expect("GOOGLE_AI_API_KEY secret must be registered");
    assert!(definition.required);
    assert_eq!(
        definition.description,
        "Google AI (Gemini) API key — Create a Gemini API key in Google AI Studio."
    );
    assert_eq!(
        definition.help_url.as_deref(),
        Some("https://aistudio.google.com/apikey")
    );
    assert_eq!(definition.example.as_deref(), Some("AIza..."));

    // Official endpoint requires a key; insecure non-loopback endpoint is rejected.
    assert_eq!(
        Google::new(None, Options::default()).err(),
        Some(HttpError::InvalidConfiguration)
    );
    assert_eq!(
        Google::new(
            Some("k"),
            Options {
                base_url: "http://example.com/v1beta".to_owned(),
                ..Options::default()
            }
        )
        .err(),
        Some(HttpError::InvalidConfiguration)
    );

    // Custom loopback endpoint can run keyless and omits X-Goog-Api-Key.
    let (tx, mut rx) = mpsc::unbounded_channel::<(HeaderMap, Value)>();
    let app = Router::new()
        .route(
            "/v1beta/models/{operation}",
            post(
                |State(tx): State<mpsc::UnboundedSender<(HeaderMap, Value)>>,
                 headers: HeaderMap,
                 Json(body): Json<Value>| async move {
                    tx.send((headers, body)).unwrap();
                    Json(json!({
                        "candidates": [{"content": {"parts": [{"text": "ok"}]}}],
                        "usageMetadata": {"promptTokenCount": 3, "candidatesTokenCount": 1}
                    }))
                },
            ),
        )
        .with_state(tx);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1beta", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let keyless = Google::new(
        None,
        Options {
            base_url,
            model: "gemini-2.0-flash".to_owned(),
            ..Options::default()
        },
    )
    .unwrap();
    assert_eq!(keyless.name(), "google");

    let events = collect(
        &keyless,
        Chat {
            stream: false,
            thinking: Some(Thinking {
                budget_tokens: 4096,
                effort: None,
            }),
            messages: vec![
                Message {
                    role: Role::Assistant,
                    reasoning: None,
                    content: Content::Blocks(vec![Block::ToolUse {
                        id: "t1".to_owned(),
                        name: "get_info".to_owned(),
                        input: json!({"id": 7}),
                        signature: None,
                    }]),
                },
                Message {
                    role: Role::User,
                    reasoning: None,
                    content: Content::Blocks(vec![Block::ToolResult {
                        tool_use_id: "t1".to_owned(),
                        content: json!({"ok": true}),
                    }]),
                },
            ],
            ..chat("keyless")
        },
    )
    .await;
    let (headers, body) = rx.try_recv().unwrap();
    assert!(headers.get("x-goog-api-key").is_none());
    // gemini-2.0-flash does not support thinkingConfig.
    assert!(body.get("generationConfig").is_none());
    // Object tool_result is passed directly (not wrapped under {"result": ...}).
    assert_eq!(
        body["contents"][1]["parts"][0]["functionResponse"],
        json!({"name": "get_info", "response": {"ok": true}})
    );
    assert!(matches!(
        events.last(),
        Some(Event::Done { usage, .. }) if usage.input_tokens == 3 && usage.output_tokens == 1
    ));

    // Thinking budget fallback works on Gemini 2.5+ when effort is None.
    let _ = collect(
        &keyless,
        Chat {
            stream: false,
            model: Some("gemini-2.5-flash".to_owned()),
            thinking: Some(Thinking {
                budget_tokens: 4096,
                effort: None,
            }),
            ..chat("budget")
        },
    )
    .await;
    let (_, budget_body) = rx.try_recv().unwrap();
    assert_eq!(
        budget_body["generationConfig"]["thinkingConfig"],
        json!({"includeThoughts": true, "thinkingBudget": 4096})
    );
    server.abort();
}

#[tokio::test]
async fn gemini_disambiguates_http_errors_retries_rate_limits_and_reports_observers() {
    #[derive(Default)]
    struct Counters {
        recover_429: AtomicUsize,
        exhaust_429: AtomicUsize,
        exhaust_500: AtomicUsize,
        cancel_429: AtomicUsize,
    }
    let counters = Arc::new(Counters::default());
    let app = Router::new()
        .route(
            "/v1beta/models/{operation}",
            post(
                |State(counters): State<Arc<Counters>>, Json(body): Json<Value>| async move {
                    let prompt = body["contents"][0]["parts"][0]["text"]
                        .as_str()
                        .unwrap_or("");
                    match prompt {
                        "plain-400" => (
                            StatusCode::BAD_REQUEST,
                            Json(json!({"error": {"message": "model xyz not found"}})),
                        )
                            .into_response(),
                        "context-400" => (
                            StatusCode::BAD_REQUEST,
                            Json(json!({"error": {"message": "The input token count exceeds the maximum"}})),
                        )
                            .into_response(),
                        "auth-403" => (
                            StatusCode::FORBIDDEN,
                            Json(json!({"error": {"message": "API key secret-leaked is invalid"}})),
                        )
                            .into_response(),
                        "teapot-418" => (
                            StatusCode::IM_A_TEAPOT,
                            Json(json!({"error": {"message": "teapot"}})),
                        )
                            .into_response(),
                        "recover-429" => {
                            let n = counters.recover_429.fetch_add(1, Ordering::SeqCst);
                            if n == 0 {
                                (
                                    StatusCode::TOO_MANY_REQUESTS,
                                    [(header::RETRY_AFTER, "0")],
                                    Json(json!({
                                        "error": {
                                            "code": 429,
                                            "status": "RESOURCE_EXHAUSTED",
                                            "message": "Resource has been exhausted (e.g. check quota)."
                                        }
                                    })),
                                )
                                    .into_response()
                            } else {
                                Json(json!({
                                    "candidates": [{"content": {"parts": [{"text": "recovered"}]}}],
                                    "usageMetadata": {"promptTokenCount": 4, "candidatesTokenCount": 2}
                                }))
                                .into_response()
                            }
                        }
                        "exhaust-429" => {
                            counters.exhaust_429.fetch_add(1, Ordering::SeqCst);
                            (
                                StatusCode::TOO_MANY_REQUESTS,
                                [(header::RETRY_AFTER, "0")],
                                Json(json!({
                                    "error": {
                                        "code": 429,
                                        "status": "RESOURCE_EXHAUSTED",
                                        "message": "slow down"
                                    }
                                })),
                            )
                                .into_response()
                        }
                        "exhaust-500" => {
                            counters.exhaust_500.fetch_add(1, Ordering::SeqCst);
                            (
                                StatusCode::INTERNAL_SERVER_ERROR,
                                [(header::RETRY_AFTER, "0")],
                                Json(json!({"error": {"code": 500, "message": "internal"}})),
                            )
                                .into_response()
                        }
                        "cancel-429" => {
                            counters.cancel_429.fetch_add(1, Ordering::SeqCst);
                            (
                                StatusCode::TOO_MANY_REQUESTS,
                                [(header::RETRY_AFTER, "30")],
                                Json(json!({"error": {"status": "RESOURCE_EXHAUSTED"}})),
                            )
                                .into_response()
                        }
                        _ => StatusCode::NOT_IMPLEMENTED.into_response(),
                    }
                },
            ),
        )
        .with_state(counters.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1beta", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let observed_rate_limits = Arc::new(Mutex::new(Vec::<RateLimitEvent>::new()));
    let provider = Google::new(
        Some("rust-google-key"),
        Options {
            base_url,
            ..Options::default()
        },
    )
    .unwrap()
    .with_rate_limit_observer({
        let observed = observed_rate_limits.clone();
        Arc::new(move |event| observed.lock().unwrap().push(event.clone()))
    });

    // Plain 400 (without code/status) -> invalid request message, distinct from generic error.
    let plain_400 = collect(
        &provider,
        Chat {
            stream: false,
            ..chat("plain-400")
        },
    )
    .await;
    assert_eq!(
        plain_400,
        vec![Event::Error {
            message: "AI request was invalid — check the model and request parameters.".to_owned(),
            error_key: Some("ai.error.apiError".to_owned()),
        }]
    );

    // 400 context-length -> "too long" message.
    let ctx_400 = collect(
        &provider,
        Chat {
            stream: false,
            ..chat("context-400")
        },
    )
    .await;
    assert!(matches!(
        ctx_400.as_slice(),
        [Event::Error { message, error_key: Some(key) }]
            if message.contains("too long") && key == "ai.error.apiError"
    ));

    // 403 -> configuration error, redacting upstream secret detail.
    let auth_403 = collect(
        &provider,
        Chat {
            stream: false,
            ..chat("auth-403")
        },
    )
    .await;
    assert_eq!(
        auth_403,
        vec![Event::Error {
            message: "AI service configuration error.".to_owned(),
            error_key: Some("ai.error.apiError".to_owned()),
        }]
    );

    // 418 -> generic service error.
    let teapot = collect(
        &provider,
        Chat {
            stream: false,
            ..chat("teapot-418")
        },
    )
    .await;
    assert_eq!(
        teapot,
        vec![Event::Error {
            message: "AI service error. Please try again.".to_owned(),
            error_key: Some("ai.error.apiError".to_owned()),
        }]
    );

    // 429 recovery triggers both provider rate-limit observer and per-call on_provider_wait.
    let per_call_waits = Arc::new(Mutex::new(Vec::<RateLimitEvent>::new()));
    let recovered = collect(
        &provider,
        Chat {
            stream: false,
            on_provider_wait: Some({
                let waits = per_call_waits.clone();
                Arc::new(move |event| waits.lock().unwrap().push(event.clone()))
            }),
            ..chat("recover-429")
        },
    )
    .await;
    assert_eq!(counters.recover_429.load(Ordering::SeqCst), 2);
    assert!(
        recovered
            .iter()
            .any(|event| matches!(event, Event::Text { content } if content == "recovered"))
    );
    {
        let waits = per_call_waits.lock().unwrap();
        assert_eq!(waits.len(), 1);
        assert_eq!(waits[0].status, 429);
        assert!(waits[0].will_retry);
        assert_eq!(waits[0].retry_after_seconds, Some(0));
        let upstream = waits[0].upstream_error.as_ref().unwrap();
        assert_eq!(
            upstream.error_type.as_ref().map(|v| v.expose()),
            Some("RESOURCE_EXHAUSTED")
        );
        assert_eq!(
            upstream.message.as_ref().map(|v| v.expose()),
            Some("Resource has been exhausted (e.g. check quota).")
        );
    }

    // 429 exhaustion retries 3 times (4 calls total) and notifies on_provider_http_error.
    observed_rate_limits.lock().unwrap().clear();
    let rejections = Arc::new(Mutex::new(Vec::<ProviderHttpRejection>::new()));
    let exhausted = collect(
        &provider,
        Chat {
            stream: false,
            on_provider_http_error: Some({
                let rejections = rejections.clone();
                Arc::new(move |rejection| rejections.lock().unwrap().push(rejection.clone()))
            }),
            ..chat("exhaust-429")
        },
    )
    .await;
    assert_eq!(counters.exhaust_429.load(Ordering::SeqCst), 4);
    assert_eq!(
        exhausted,
        vec![Event::Error {
            message: "AI rate limit exceeded. Please try again shortly.".to_owned(),
            error_key: Some("ai.error.apiError".to_owned()),
        }]
    );
    {
        let events = observed_rate_limits.lock().unwrap();
        assert_eq!(events.len(), 4);
        assert!(events[0].will_retry);
        assert!(!events[3].will_retry);
        let rejected = rejections.lock().unwrap();
        assert_eq!(rejected.len(), 1);
        assert_eq!(rejected[0].status, 429);
        assert_eq!(
            rejected[0].detail.as_ref().map(|v| v.expose()),
            Some("slow down")
        );
    }

    // 500 retries 3 times, does NOT invoke on_rate_limit, and maps to overloaded message.
    observed_rate_limits.lock().unwrap().clear();
    let failed_500 = collect(
        &provider,
        Chat {
            stream: false,
            ..chat("exhaust-500")
        },
    )
    .await;
    assert_eq!(counters.exhaust_500.load(Ordering::SeqCst), 4);
    assert!(observed_rate_limits.lock().unwrap().is_empty());
    assert_eq!(
        failed_500,
        vec![Event::Error {
            message: "AI service is temporarily overloaded. Please try again in a moment."
                .to_owned(),
            error_key: Some("ai.error.apiError".to_owned()),
        }]
    );

    // Caller cancellation during backoff terminates immediately with ChatError::Cancelled.
    let cancel_params = Chat {
        stream: false,
        ..chat("cancel-429")
    };
    let cancel_token = cancel_params.cancellation.clone();
    let cancel_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        cancel_token.cancel();
    });
    let cancelled: Vec<Result<Event, ChatError>> = provider.chat(cancel_params).collect().await;
    cancel_task.await.unwrap();
    assert_eq!(counters.cancel_429.load(Ordering::SeqCst), 1);
    assert_eq!(cancelled, vec![Err(ChatError::Cancelled)]);

    server.abort();
}

#[tokio::test]
async fn gemini_handles_non_streaming_keep_alive_malformed_sse_and_identity_mismatch() {
    let app = Router::new().route(
        "/v1beta/models/{operation}",
        post(
            |OriginalUri(uri): OriginalUri, Json(body): Json<Value>| async move {
                let prompt = body["contents"][0]["parts"][0]["text"]
                    .as_str()
                    .unwrap_or("");
                match prompt {
                    "non-stream-ok" => {
                        assert_eq!(uri.query(), None);
                        (
                            [("request-id", "trace-non-stream")],
                            Json(json!({
                                "candidates": [{
                                    "content": {
                                        "parts": [
                                            {"text": "Done"},
                                            {"functionCall": {"name": "f", "args": {"a": 1}}}
                                        ]
                                    }
                                }],
                                "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 2}
                            })),
                        )
                            .into_response()
                    }
                    "non-stream-bad-json" => {
                        ([("content-type", "text/html")], "<html>proxy</html>").into_response()
                    }
                    "sse-edge-cases" => (
                        [
                            ("content-type", "text/event-stream"),
                            ("request-id", "trace-sse-1"),
                        ],
                        concat!(
                            ": keepalive ping\n\n",
                            "data: not-valid-json\n\n",
                            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"toolResponse\":{}}]}}]}\n\n",
                            "data: {\"modelVersion\":\"gemini-served-001\",\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hello\"}]}}]}\n\n",
                        ),
                    )
                        .into_response(),
                    "sse-identity-mismatch" => (
                        [("content-type", "text/event-stream")],
                        "data: {\"user\":\"someone_else\",\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"theirs\"}]}}]}\n\n",
                    )
                        .into_response(),
                    "sse-rate-limit-error" => (
                        [("content-type", "text/event-stream")],
                        concat!(
                            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"partial\"}]}}]}\n\n",
                            "data: {\"error\":{\"code\":429,\"status\":\"RESOURCE_EXHAUSTED\",\"message\":\"quota reached\"}}\n\n",
                            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"unreachable\"}]}}]}\n\n",
                        ),
                    )
                        .into_response(),
                    _ => StatusCode::NOT_IMPLEMENTED.into_response(),
                }
            },
        ),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1beta", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let provider = Google::new(
        Some("rust-google-key"),
        Options {
            base_url,
            ..Options::default()
        },
    )
    .unwrap();

    // Non-streaming happy path (:generateContent, no alt=sse).
    let non_stream = collect(
        &provider,
        Chat {
            stream: false,
            ..chat("non-stream-ok")
        },
    )
    .await;
    assert!(
        non_stream
            .iter()
            .any(|event| matches!(event, Event::Text { content } if content == "Done"))
    );
    assert!(non_stream
        .iter()
        .any(|event| matches!(event, Event::ToolUse { name, input, .. } if name == "f" && *input == json!({"a": 1}))));
    assert!(matches!(
        non_stream.last(),
        Some(Event::Done { usage, provider: Some(meta) })
            if usage.input_tokens == 5
                && usage.output_tokens == 2
                && meta.trace_id.as_deref() == Some("trace-non-stream")
    ));

    // Non-streaming 200 with non-JSON body yields sanitized error event.
    let bad_json = collect(
        &provider,
        Chat {
            stream: false,
            ..chat("non-stream-bad-json")
        },
    )
    .await;
    assert_eq!(
        bad_json,
        vec![Event::Error {
            message: "AI service error. Please try again.".to_owned(),
            error_key: Some("ai.error.apiError".to_owned()),
        }]
    );

    // Streaming: SSE comment + malformed JSON skipped + empty-event chunk -> keep_alive + clean EOF without finishReason -> Done.
    let sse = collect(
        &provider,
        Chat {
            stream: true,
            ..chat("sse-edge-cases")
        },
    )
    .await;
    assert!(sse.iter().any(|event| matches!(event, Event::KeepAlive)));
    assert!(
        sse.iter()
            .any(|event| matches!(event, Event::Text { content } if content == "hello"))
    );
    assert!(matches!(
        sse.last(),
        Some(Event::Done { provider: Some(meta), .. })
            if meta.model.as_deref() == Some("gemini-served-001")
                && meta.trace_id.as_deref() == Some("trace-sse-1")
    ));

    // Identity mismatch refuses reply before streaming any text.
    let mismatched = collect(
        &provider,
        Chat {
            stream: true,
            end_user_id: Some("mol_ours".to_owned()),
            ..chat("sse-identity-mismatch")
        },
    )
    .await;
    assert!(
        !mismatched
            .iter()
            .any(|event| matches!(event, Event::Text { .. }))
    );
    assert!(matches!(
        mismatched.as_slice(),
        [Event::Error { error_key: Some(key), .. }] if key == "ai.error.apiError"
    ));

    // Mid-stream rate-limit error preserves partial content, stops immediately, emits no Done.
    let rate_err = collect(
        &provider,
        Chat {
            stream: true,
            ..chat("sse-rate-limit-error")
        },
    )
    .await;
    assert!(
        rate_err
            .iter()
            .any(|event| matches!(event, Event::Text { content } if content == "partial"))
    );
    assert!(
        !rate_err
            .iter()
            .any(|event| matches!(event, Event::Text { content } if content == "unreachable"))
    );
    assert!(
        !rate_err
            .iter()
            .any(|event| matches!(event, Event::Done { .. }))
    );
    assert_eq!(
        rate_err.last(),
        Some(&Event::Error {
            message: "AI rate limit exceeded. Please try again shortly.".to_owned(),
            error_key: Some("ai.error.apiError".to_owned()),
        })
    );

    server.abort();
}
