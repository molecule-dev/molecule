use std::time::Duration;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router, routing::post};
use futures_util::StreamExt;
use molecule_api::ai::{AiProvider, Block, Chat, Content, Event, Message, Role, Thinking};
use molecule_api_ai_openai::{Local, LocalOptions};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

async fn reply(
    State(observed): State<mpsc::UnboundedSender<(Option<String>, Value)>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let credential = headers
        .get(header::AUTHORIZATION)
        .map(|value| value.to_str().unwrap().to_owned());
    observed.send((credential, body.clone())).unwrap();
    if body["model"] == "rust-missing" {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error":{"message":"rust-sensitive-error-body"}})),
        )
            .into_response();
    }
    if body["stream"] != true {
        return Json(json!({"choices":[{"message":{"content":"rust full result"}}],"usage":{"prompt_tokens":9,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":4}}})).into_response();
    }
    ([(header::CONTENT_TYPE, "text/event-stream")], concat!(
        ": local inference keepalive\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"rust streamed result\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":9,\"completion_tokens\":3,\"completion_tokens_details\":{\"reasoning_tokens\":2},\"prompt_tokens_details\":{\"cached_tokens\":4}}}\n\n",
        "data: [DONE]\n\n",
    )).into_response()
}

#[tokio::test]
async fn local_gpu_stub_supports_keyless_callers_tool_history_and_wire_errors() {
    assert!(Local::new(None, LocalOptions::default()).is_ok());
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/v1/chat/completions", post(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let options = || LocalOptions {
        base_url: base_url.clone(),
        model: "rust-local".to_owned(),
        timeout: Duration::from_secs(8),
    };
    let provider = Local::new(None, options()).unwrap();
    let chat = Chat {
        messages: vec![Message {
            role: Role::User,
            reasoning: None,
            content: Content::Blocks(vec![
                Block::ToolResult {
                    tool_use_id: "rust-tool".to_owned(),
                    content: "rust tool result".into(),
                },
                Block::Image {
                    media_type: "image/png".to_owned(),
                    data: "AAAA".to_owned(),
                },
            ]),
        }],
        thinking: Some(Thinking {
            budget_tokens: 500,
            effort: Some("low".to_owned()),
        }),
        temperature: Some(0.1),
        end_user_id: Some("rust-user".to_owned()),
        ..Chat::default()
    };
    let events = provider
        .chat(chat)
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    let (credential, body) = requests.try_recv().unwrap();
    assert_eq!(credential, None);
    assert_eq!(body["model"], "rust-local");
    assert_eq!(body["user"], "rust-user");
    assert_eq!(body["reasoning_effort"], "low");
    assert_eq!(body["temperature"], 0.1);
    assert_eq!(body["max_tokens"], 4096);
    assert_eq!(
        body["messages"][0],
        json!({"role":"tool","tool_call_id":"rust-tool","content":"rust tool result"})
    );
    assert_eq!(
        body["messages"][1]["content"][0]["image_url"]["url"],
        "data:image/png;base64,AAAA"
    );
    assert!(events.iter().any(|event| matches!(event, Event::KeepAlive)));
    assert!(
        matches!(events.last(), Some(Event::Done{usage, ..}) if usage.input_tokens == 5 && usage.output_tokens == 3 && usage.reasoning_output_tokens == Some(2))
    );

    let authenticated = Local::new(Some("rust-local-fixture"), options()).unwrap();
    let events = authenticated
        .chat(Chat {
            stream: false,
            ..Chat::default()
        })
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    assert!(matches!(events.first(), Some(Event::Text{content}) if content == "rust full result"));
    let (credential, body) = requests.try_recv().unwrap();
    assert_eq!(credential.as_deref(), Some("Bearer rust-local-fixture"));
    assert!(body.get("stream").is_none());
    let events = provider
        .chat(Chat {
            model: Some("rust-missing".to_owned()),
            ..Chat::default()
        })
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    assert!(
        matches!(events.as_slice(), [Event::Error{message,error_key:Some(key)}] if key == "ai.error.apiError" && message.contains("endpoint or model not found") && !message.contains("rust-sensitive"))
    );
    server.abort();
}

#[tokio::test]
async fn local_preserves_extra_body_stop_sequences_reasoning_and_observes_rate_limits() {
    use std::sync::{Arc, Mutex};

    use molecule_api::ai::RateLimitEvent;
    use molecule_api::secrets::Definitions;

    let definitions = Definitions::default();
    Local::register_secrets(&definitions);
    let base_def = definitions.get("LOCAL_AI_BASE_URL").unwrap();
    assert!(!base_def.required);
    assert_eq!(
        base_def.default.as_ref().map(|v| v.expose()),
        Some("http://localhost:11434/v1")
    );
    let key_def = definitions.get("LOCAL_AI_API_KEY").unwrap();
    assert!(!key_def.required);

    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route(
            "/v1/chat/completions",
            post(
                move |State(tx): State<mpsc::UnboundedSender<Value>>, Json(body): Json<Value>| async move {
                    tx.send(body.clone()).unwrap();
                    if body["model"] == "rust-busy" {
                        return (
                            StatusCode::TOO_MANY_REQUESTS,
                            [(header::RETRY_AFTER, "0")],
                            Json(json!({"error":{"message":"busy"}})),
                        )
                            .into_response();
                    }
                    if body["stream"] != true {
                        return Json(json!({
                            "id": "local-nonstream-id",
                            "model": "rust-local",
                            "choices": [{"message": {"reasoning": "local nonstream thought", "content": "ok"}}],
                            "usage": {"prompt_tokens": 5, "completion_tokens": 2}
                        }))
                        .into_response();
                    }
                    (
                        [(header::CONTENT_TYPE, "text/event-stream")],
                        concat!(
                            "data: {\"id\":\"local-stream-id\",\"choices\":[{\"delta\":{\"reasoning\":\"streamed thought\",\"content\":\"hi\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":2}}\n\n",
                            "data: [DONE]\n\n",
                        ),
                    )
                        .into_response()
                },
            ),
        )
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let reports = Arc::new(Mutex::new(Vec::<RateLimitEvent>::new()));
    let captured = reports.clone();
    let provider = Local::new(
        None,
        LocalOptions {
            base_url,
            model: "rust-local".to_owned(),
            timeout: Duration::from_secs(8),
        },
    )
    .unwrap()
    .with_rate_limit_observer(Arc::new(move |event| {
        captured.lock().unwrap().push(event.clone())
    }));

    let mut chat = Chat {
        stop: vec![
            "S1".into(),
            "S2".into(),
            "S3".into(),
            "S4".into(),
            "S5".into(),
        ],
        ..Chat::default()
    };
    chat.extra_body.insert("top_p".into(), json!(0.85));
    chat.extra_body.insert("model".into(), json!("hijack"));

    let streamed = provider
        .chat(chat.clone())
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    let body = requests.try_recv().unwrap();
    assert_eq!(body["top_p"], 0.85);
    assert_eq!(body["model"], "rust-local");
    assert_eq!(body["stop"], json!(["S1", "S2", "S3", "S4"]));
    assert!(streamed.iter().any(
        |event| matches!(event, Event::Thinking { content } if content == "streamed thought")
    ));

    let full = provider
        .chat(Chat {
            stream: false,
            ..chat
        })
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    let _ = requests.try_recv().unwrap();
    assert!(full.iter().any(
        |event| matches!(event, Event::Thinking { content } if content == "local nonstream thought")
    ));
    assert!(matches!(
        full.last(),
        Some(Event::Done { provider: Some(meta), .. }) if meta.response_id.as_deref() == Some("local-nonstream-id")
    ));

    let failed = provider
        .chat(Chat {
            model: Some("rust-busy".into()),
            ..Chat::default()
        })
        .map(|event| event.unwrap())
        .collect::<Vec<_>>()
        .await;
    assert!(matches!(
        failed.as_slice(),
        [Event::Error { message, .. }] if message == "AI rate limit exceeded. Please try again shortly."
    ));
    assert_eq!(reports.lock().unwrap().len(), 4);
    server.abort();
}
