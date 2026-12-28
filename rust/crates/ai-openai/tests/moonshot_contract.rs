use std::collections::BTreeMap;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use futures_util::StreamExt;
use molecule_api::ai::{
    AiProvider, Chat, Content, Event, Message, Role, ServerTool, Thinking, Tool,
};
use molecule_api_ai_openai::{Moonshot, MoonshotOptions};
use serde_json::{Map, Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use uuid::Uuid;

fn chat(model: &str, content: &str) -> Chat {
    Chat {
        model: Some(model.to_owned()),
        messages: vec![Message {
            role: Role::User,
            reasoning: None,
            content: Content::Text(content.to_owned()),
        }],
        request_id: Some(format!("rust-moonshot-{}", Uuid::new_v4())),
        end_user_id: Some("rust-conformance".to_owned()),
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
    sender.send((headers, body.clone())).unwrap();
    if body["model"] == "rust-quota" {
        return (StatusCode::TOO_MANY_REQUESTS, Json(json!({"error":{"type":"exceeded_current_quota_error","message":"rust-sensitive-error-body"}}))).into_response();
    }
    ([("content-type","text/event-stream")], concat!(
        "data: {\"id\":\"rust-moonshot-response\",\"choices\":[{\"delta\":{\"reasoning_content\":\"rust think\",\"content\":\"rust answer\"},\"finish_reason\":\"stop\"}]}\n\n",
        "data: {\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,\"prompt_tokens_details\":{\"cached_tokens\":4},\"completion_tokens_details\":{\"reasoning_tokens\":3}}}\n\n",
        "data: [DONE]\n\n",
    )).into_response()
}

async fn events(provider: &Moonshot, config: Chat) -> Vec<Event> {
    provider
        .chat(config)
        .map(|event| event.unwrap())
        .collect()
        .await
}

#[tokio::test]
async fn moonshot_compatible_chat_respects_model_families_and_rejects_exhausted_quota() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/compat/chat/completions", post(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/compat", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Moonshot::new(
        Some("rust-kimi-fixture"),
        MoonshotOptions {
            base_url,
            completions_path: "/chat/completions".to_owned(),
            model_map: BTreeMap::from([
                (
                    "kimi-k3.1-pro-highspeed".to_owned(),
                    "rust-rehost-k3".to_owned(),
                ),
                ("kimi-k2.7-code".to_owned(), "rust-rehost-code".to_owned()),
            ]),
            ..MoonshotOptions::default()
        },
    )
    .unwrap();
    let input = |model| Chat {
        thinking: Some(Thinking {
            budget_tokens: 8_000,
            effort: Some("low".to_owned()),
        }),
        temperature: Some(0.5),
        server_tools: vec![search()],
        ..chat(model, "rust fixture")
    };
    let result = events(&provider, input("kimi-k3.1-pro-highspeed")).await;
    let (headers, body) = requests.try_recv().unwrap();
    assert_eq!(headers["authorization"], "Bearer rust-kimi-fixture");
    assert_eq!(body["model"], "rust-rehost-k3");
    assert_eq!(body["user"], "rust-conformance");
    assert_eq!(body["reasoning_effort"], "low");
    assert_eq!(body["temperature"], 0.5);
    assert!(body.get("thinking").is_none());
    assert!(body.get("tools").is_none());
    assert!(
        matches!(result.last(), Some(Event::Done {usage,..}) if usage.web_search_requests.is_none() && usage.input_tokens == 6 && usage.cache_read_input_tokens == Some(4) && usage.reasoning_output_tokens == Some(3))
    );

    events(&provider, input("kimi-k2.7-code")).await;
    let (_, body) = requests.try_recv().unwrap();
    assert_eq!(body["model"], "rust-rehost-code");
    assert!(body.get("reasoning_effort").is_none());
    assert!(body.get("thinking").is_none());

    let errors = events(&provider, input("rust-quota")).await;
    assert!(
        matches!(errors.as_slice(), [Event::Error {message,..}] if message.contains("unavailable right now") && !message.contains("rust-sensitive"))
    );
    requests.try_recv().unwrap();
    assert!(requests.try_recv().is_err());
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured Moonshot credentials for one small live chat request"]
async fn moonshot_live_chat_reports_text_and_usage() {
    let provider =
        Moonshot::from_env().unwrap_or_else(|_| panic!("Moonshot configuration unavailable"));
    let result = events(
        &provider,
        Chat {
            max_tokens: Some(256),
            thinking: Some(Thinking {
                budget_tokens: 2_000,
                effort: Some("low".to_owned()),
            }),
            ..chat("kimi-k2.6", "Reply with the single word rust.")
        },
    )
    .await;
    assert!(result.iter().any(|event| matches!(event, Event::Text {content} if content.to_ascii_lowercase().contains("rust"))), "Moonshot live chat produced no answer");
    assert!(
        matches!(result.last(), Some(Event::Done {usage,..}) if usage.input_tokens > 0 && usage.output_tokens > 0),
        "Moonshot did not report native usage"
    );
}

#[tokio::test]
#[ignore = "requires configured Moonshot credentials for one public web search"]
async fn moonshot_live_responses_reports_text_and_native_usage() {
    let provider =
        Moonshot::from_env().unwrap_or_else(|_| panic!("Moonshot configuration unavailable"));
    let result = events(&provider, Chat {
        max_tokens: Some(320),
        thinking: Some(Thinking { budget_tokens: 2_000, effort: Some("low".to_owned()) }),
        server_tools: vec![search()],
        ..chat("kimi-k3.1-pro", "Use a live web search to find today's latest public NASA news headline from NASA's official website. Return one sentence with the headline and source link.")
    }).await;
    assert!(
        result
            .iter()
            .any(|event| matches!(event, Event::Text {content} if !content.trim().is_empty())),
        "Moonshot live search produced no answer"
    );
    assert!(
        matches!(result.last(), Some(Event::Done {usage,provider:Some(meta)}) if usage.input_tokens > 0 && usage.output_tokens > 0 && usage.web_search_requests.is_none_or(|count| count > 0) && meta.endpoint.as_deref().is_some_and(|endpoint| endpoint.ends_with("/v1/responses"))),
        "Moonshot did not report usage for a native Responses request"
    );
}

#[tokio::test]
#[ignore = "requires configured Moonshot credentials for up to two public web searches"]
async fn moonshot_live_responses_runs_a_web_search_beside_a_function_tool() {
    let provider =
        Moonshot::from_env().unwrap_or_else(|_| panic!("Moonshot configuration unavailable"));
    // Whether the model searches stays its choice, so one searched turn is accepted
    // out of two sends. A turn that never searched is what went unnoticed until
    // 2026-12-28: a text message went out as a bare content string, a form this
    // endpoint never searches for (request::responses_input).
    let mut searched = false;
    for _ in 0..2 {
        let result = events(
            &provider,
            Chat {
                max_tokens: Some(1_024),
                thinking: Some(Thinking {
                    budget_tokens: 2_000,
                    effort: Some("low".to_owned()),
                }),
                tools: vec![Tool {
                    name: "get_weather".to_owned(),
                    description: "Get the current weather for a city.".to_owned(),
                    input_schema: json!({"type":"object","properties":{"city":{"type":"string"}}}),
                }],
                server_tools: vec![search()],
                ..chat(
                    "kimi-k3.2-flash",
                    "Use web search to find one top technology news headline from today. State it in one sentence.",
                )
            },
        )
        .await;
        assert!(
            matches!(result.last(), Some(Event::Done {usage,provider:Some(meta)}) if usage.input_tokens > 0 && usage.output_tokens > 0 && meta.endpoint.as_deref().is_some_and(|endpoint| endpoint.ends_with("/v1/responses"))),
            "Moonshot did not report usage for a native Responses request"
        );
        if matches!(result.last(), Some(Event::Done {usage,..}) if usage.web_search_requests.is_some_and(|count| count > 0))
        {
            searched = true;
            break;
        }
    }
    assert!(
        searched,
        "Moonshot completed two search requests without running a web search"
    );
}

#[tokio::test]
async fn moonshot_retries_until_cancelled_observes_rate_limits_and_replays_chat_reasoning() {
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };
    use std::time::Duration;

    use axum::http::header;
    use molecule_api::ai::{Block, ChatError, RateLimitEvent};
    use molecule_api::secrets::Definitions;

    let definitions = Definitions::default();
    Moonshot::register_secrets(&definitions);
    let def = definitions.get("MOONSHOT_API_KEY").unwrap();
    assert!(def.required);

    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_clone = attempts.clone();
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route(
            "/v1/chat/completions",
            post(
                move |State(tx): State<mpsc::UnboundedSender<Value>>, Json(body): Json<Value>| {
                    let attempts = attempts_clone.clone();
                    async move {
                        tx.send(body.clone()).unwrap();
                        match body["model"].as_str().unwrap_or_default() {
                            "rust-until-cancelled" => {
                                attempts.fetch_add(1, Ordering::Relaxed);
                                (
                                    StatusCode::TOO_MANY_REQUESTS,
                                    [(header::RETRY_AFTER, "0")],
                                    Json(json!({"error":{"type":"exceeded_current_quota_error","message":"balance empty"}})),
                                )
                                    .into_response()
                            }
                            "rust-context" => (
                                StatusCode::BAD_REQUEST,
                                Json(json!({"error":{"message":"exceeded token limit"}})),
                            )
                                .into_response(),
                            _ => Json(json!({
                                "id": "m1",
                                "choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}],
                                "usage": {"prompt_tokens": 3, "completion_tokens": 1}
                            }))
                            .into_response(),
                        }
                    }
                },
            ),
        )
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let reports = Arc::new(Mutex::new(Vec::<RateLimitEvent>::new()));
    let captured = reports.clone();
    let provider = Moonshot::new(
        Some("rust-kimi-fixture"),
        MoonshotOptions {
            base_url,
            rate_limit_retries: 0,
            ..MoonshotOptions::default()
        },
    )
    .unwrap()
    .retry_until_cancelled(true)
    .with_rate_limit_observer(Arc::new(move |event| {
        captured.lock().unwrap().push(event.clone())
    }));

    // 1) Reasoning replay on plain + tool_calls assistant messages, and budget fallback on kimi-k2.6
    let mut replay_chat = chat("kimi-k2.6", "hi");
    replay_chat.stream = false;
    replay_chat.thinking = Some(Thinking {
        budget_tokens: 9_000,
        effort: Some(String::new()),
    });
    replay_chat.messages.push(Message {
        role: Role::Assistant,
        reasoning: Some("prior thought".into()),
        content: Content::Text("thinking done".into()),
    });
    replay_chat.messages.push(Message {
        role: Role::Assistant,
        reasoning: None,
        content: Content::Blocks(vec![Block::ToolUse {
            id: "c1".into(),
            name: "lookup".into(),
            input: json!({}),
            signature: None,
        }]),
    });
    let ok = events(&provider, replay_chat).await;
    assert!(matches!(ok.last(), Some(Event::Done { .. })));
    let wire = requests.try_recv().unwrap();
    assert_eq!(wire["reasoning_effort"], "high");
    assert_eq!(wire["messages"][1]["reasoning_content"], "prior thought");
    assert_eq!(wire["messages"][2]["reasoning_content"], "");

    // 2) 400 context error classifies with /compact hint
    let ctx = events(&provider, chat("rust-context", "hi")).await;
    assert!(matches!(
        ctx.as_slice(),
        [Event::Error { message, .. }] if message.contains("Use /compact")
    ));
    let _ = requests.try_recv().unwrap();

    // 3) retry_until_cancelled keeps retrying exceeded_current_quota_error past rate_limit_retries=0 until cancelled
    let retry_chat = chat("rust-until-cancelled", "hi");
    let cancel = retry_chat.cancellation.clone();
    let mut stream = provider.chat(retry_chat);
    let watcher = async {
        // Wait until at least 2 attempts have hit the server (proving quota retry proceeded past 0 retries)
        let _ = requests.recv().await.unwrap();
        let _ = requests.recv().await.unwrap();
        cancel.cancel();
    };
    let (item, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(stream.next(), watcher)
    })
    .await
    .unwrap();
    assert!(matches!(item, Some(Err(ChatError::Cancelled))));
    assert!(attempts.load(Ordering::Relaxed) >= 2);
    assert!(reports.lock().unwrap().iter().all(|r| r.will_retry));
    server.abort();
}
