use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum::{Json, Router, routing::post};
use futures_util::StreamExt;
use molecule_api::ai::{
    AiProvider, Chat, Content, Event, Message, RateLimitEvent, Role, ServerTool, Thinking,
};
use molecule_api_ai_openai::{Xai, XaiOptions};
use serde_json::{Map, Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use uuid::Uuid;

async fn reply(
    State(observed): State<mpsc::UnboundedSender<Value>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-xai-fixture");
    observed.send(body).unwrap();
    (
        [(header::CONTENT_TYPE, "text/event-stream")],
        concat!(
            "data: {\"id\":\"rust-reply\",\"model\":\"rust-model\",\"choices\":[{\"delta\":{\"content\":\"rust answer\",\"reasoning_content\":\"rust thought\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,\"prompt_tokens_details\":{\"cached_tokens\":2},\"completion_tokens_details\":{\"reasoning_tokens\":7},\"num_server_side_tools_used\":10}}\n\n",
            "data: [DONE]\n\n",
        ),
    )
}

fn message(text: &str) -> Message {
    Message {
        role: Role::User,
        content: Content::Text(text.to_owned()),
        reasoning: None,
    }
}

#[tokio::test]
async fn xai_retries_rate_limits_and_classifies_both_vendor_rejection_shapes() {
    let app = Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            match body["model"].as_str().unwrap() {
                "rust-xai-rate" => (
                    StatusCode::TOO_MANY_REQUESTS,
                    [(header::RETRY_AFTER, "0")],
                    Json(json!({
                        "code":"rust-vendor-throttle", "error":"rust-provider-detail"
                    })),
                )
                    .into_response(),
                "rust-xai-image" => (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "code":"invalid_image", "error":"rust-provider-detail"
                    })),
                )
                    .into_response(),
                "rust-xai-context" => (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "error":{"message":"rust-provider-detail: too many tokens"}
                    })),
                )
                    .into_response(),
                "rust-xai-stream" => (
                    [(header::CONTENT_TYPE, "text/event-stream")],
                    "data: {\"error\":{\"code\":529,\"message\":\"rust-provider-detail\"}}\n\n",
                )
                    .into_response(),
                _ => (StatusCode::BAD_GATEWAY, "rust-provider-detail").into_response(),
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let service = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let reports = Arc::new(Mutex::new(Vec::<RateLimitEvent>::new()));
    let captured = Arc::clone(&reports);
    let provider = Xai::new(
        Some("rust-xai-fixture"),
        XaiOptions {
            base_url,
            timeout: Duration::from_secs(10),
            ..XaiOptions::default()
        },
    )
    .unwrap()
    .with_rate_limit_observer(Arc::new(move |report| {
        captured.lock().unwrap().push(report.clone())
    }));
    for (model, expected) in [
        (
            "rust-xai-rate",
            "AI rate limit exceeded. Please try again shortly.",
        ),
        (
            "rust-xai-image",
            "An attached image was rejected by the AI provider (too small or invalid). Remove or replace the attachment and try again.",
        ),
        (
            "rust-xai-context",
            "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
        ),
        (
            "rust-xai-stream",
            "AI service is temporarily overloaded. Please try again in a moment.",
        ),
        ("rust-xai-other", "AI service error. Please try again."),
    ] {
        let events = provider
            .chat(Chat {
                messages: vec![message("rust-fixture")],
                model: Some(model.into()),
                ..Chat::default()
            })
            .map(Result::unwrap)
            .collect::<Vec<_>>()
            .await;
        assert!(
            matches!(events.as_slice(), [Event::Error { message, error_key }] if message == expected && error_key.as_deref() == Some("ai.error.apiError"))
        );
    }
    let reports = reports.lock().unwrap();
    assert_eq!(reports.len(), 4);
    for (index, report) in reports.iter().enumerate() {
        assert_eq!(report.attempt, index as u64 + 1);
        assert_eq!(report.provider, "xai");
        assert_eq!(report.status, 429);
        assert_eq!(report.retry_after_seconds, Some(0));
        assert_eq!(report.will_retry, index < 3);
        let upstream = report.upstream_error.as_ref().unwrap();
        assert_eq!(
            upstream.error_type.as_ref().unwrap().expose(),
            "rust-vendor-throttle"
        );
        assert_eq!(
            upstream.message.as_ref().unwrap().expose(),
            "rust-provider-detail"
        );
        assert!(!format!("{report:?}").contains("rust-provider-detail"));
        assert!(
            !serde_json::to_string(report)
                .unwrap()
                .contains("rust-provider-detail")
        );
    }
    assert_eq!(reports[3].retry_in_ms, 0);
    service.abort();
}

#[tokio::test]
async fn xai_compatible_chat_uses_user_attribution_and_counts_reasoning_separately() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/v1/chat/completions", post(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Xai::new(
        Some("rust-xai-fixture"),
        XaiOptions {
            base_url,
            timeout: Duration::from_secs(8),
            ..XaiOptions::default()
        },
    )
    .unwrap();
    let chat = Chat {
        messages: vec![message("rust-test prompt")],
        model: Some("rust-model".to_owned()),
        thinking: Some(Thinking {
            budget_tokens: 8_000,
            effort: None,
        }),
        temperature: Some(0.5),
        server_tools: vec![ServerTool {
            name: "rust-search".to_owned(),
            kind: "web_search".to_owned(),
            options: Map::new(),
        }],
        end_user_id: Some("rust-user".to_owned()),
        ..Chat::default()
    };
    let events = provider
        .chat(chat)
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    let input = requests.try_recv().unwrap();
    assert_eq!(input["user"], "rust-user");
    assert_eq!(input["reasoning_effort"], "high");
    assert!(input.get("safety_identifier").is_none());
    assert!(input.get("temperature").is_none());
    assert!(input.get("tools").is_none());
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::Thinking{content} if content == "rust thought"))
    );
    assert!(
        matches!(events.last(), Some(Event::Done{usage, ..}) if usage.input_tokens == 8 && usage.output_tokens == 12 && usage.reasoning_output_tokens == Some(7) && usage.metered_output_tokens == Some(5) && usage.web_search_requests.is_none())
    );
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured xAI credentials for one small live chat request"]
async fn xai_live_chat_reports_text_and_usage() {
    let provider = Xai::from_env().unwrap_or_else(|_| panic!("xAI configuration unavailable"));
    let chat = Chat {
        messages: vec![message("Rust fixture. Reply with exactly the word rust.")],
        model: Some("grok-4.3".to_owned()),
        max_tokens: Some(64),
        thinking: Some(Thinking {
            budget_tokens: 0,
            effort: Some("none".to_owned()),
        }),
        end_user_id: Some("rust-conformance".to_owned()),
        request_id: Some(format!("rust-xai-{}", Uuid::new_v4())),
        ..Chat::default()
    };
    let mut stream = provider.chat(chat);
    let mut text = String::new();
    let mut metered = false;
    while let Some(event) = stream.next().await {
        match event {
            Ok(Event::Text { content }) => text.push_str(&content),
            Ok(Event::Done { usage, .. }) => {
                metered = usage.input_tokens > 0 && usage.output_tokens > 0
            }
            Ok(Event::Error { .. }) | Err(_) => panic!("xAI live stream returned an error"),
            _ => {}
        }
    }
    assert!(
        metered && text.to_ascii_lowercase().contains("rust"),
        "missing live text or usage"
    );
}

#[tokio::test]
#[ignore = "requires configured xAI credentials for one Responses request against a public fixture"]
async fn xai_live_responses_reports_web_search_usage() {
    let provider = Xai::from_env().unwrap_or_else(|_| panic!("xAI configuration unavailable"));
    let chat = Chat {
        messages: vec![message(
            "Rust fixture. Use your web search tool to find the heading on example.com and return that heading in one line.",
        )],
        model: Some("grok-4.3".to_owned()),
        max_tokens: Some(96),
        server_tools: vec![ServerTool {
            name: "rust-search".to_owned(),
            kind: "web_search".to_owned(),
            options: serde_json::from_value(json!({"allowed_domains":["example.com"]})).unwrap(),
        }],
        end_user_id: Some("rust-conformance".to_owned()),
        request_id: Some(format!("rust-xai-{}", Uuid::new_v4())),
        ..Chat::default()
    };
    let mut stream = provider.chat(chat);
    let mut text = String::new();
    let mut metered = false;
    while let Some(event) = stream.next().await {
        match event {
            Ok(Event::Text { content }) => text.push_str(&content),
            Ok(Event::Done { usage, provider }) => {
                metered = usage.web_search_requests.is_some_and(|count| count > 0)
                    && provider
                        .and_then(|meta| meta.endpoint)
                        .is_some_and(|url| url.ends_with("/v1/responses"));
            }
            Ok(Event::Error { .. }) | Err(_) => {
                panic!("xAI live Responses stream returned an error")
            }
            _ => {}
        }
    }
    assert!(
        metered && text.to_ascii_lowercase().contains("example domain"),
        "missing live text or search usage"
    );
}
