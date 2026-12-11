use std::collections::BTreeMap;

use axum::{Json, Router, extract::State, routing::post};
use futures_util::StreamExt;
use molecule_api::ai::{
    AiProvider, Block, Chat, ChatError, Content, Event, Message, Role, ServerTool, Thinking,
};
use molecule_api::http::HttpError;
use molecule_api_ai_openai::{MiniMax, MiniMaxOptions};
use serde_json::{Map, Value, json};
use tokio::{net::TcpListener, sync::mpsc};
use uuid::Uuid;

fn chat(content: &str) -> Chat {
    Chat {
        messages: vec![Message {
            role: Role::User,
            reasoning: None,
            content: Content::Text(content.to_owned()),
        }],
        max_tokens: Some(768),
        request_id: Some(format!("rust-minimax-{}", Uuid::new_v4())),
        end_user_id: Some("rust-conformance".to_owned()),
        thinking: Some(Thinking {
            budget_tokens: 100,
            effort: Some("low".to_owned()),
        }),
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
    State(sender): State<mpsc::UnboundedSender<Value>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    sender.send(body).unwrap();
    Json(json!({
        "id":"rust-minimax-fixture",
        "choices":[{"message":{"content":"rust answer","reasoning_content":"rust reasoning"},"finish_reason":"stop"}],
        "usage":{"prompt_tokens":12,"completion_tokens":6,"prompt_tokens_details":{"cached_tokens":3}}
    }))
}

async fn events(provider: &MiniMax, params: Chat) -> Vec<Event> {
    provider
        .chat(params)
        .map(|event| event.unwrap())
        .collect()
        .await
}

#[tokio::test]
async fn minimax_canonical_models_choose_reasoning_images_and_compatible_paths() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/compat/chat", post(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/compat", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = MiniMax::new(
        Some("rust-minimax-fixture"),
        MiniMaxOptions {
            base_url,
            completions_path: "/chat".to_owned(),
            model_map: BTreeMap::from([(
                "minimax-m4".to_owned(),
                "rust-mapped-effort-model".to_owned(),
            )]),
            ..MiniMaxOptions::default()
        },
    )
    .unwrap();
    for (model, expected) in [
        ("minimax-m4", "adaptive"),
        ("minimax-m3", "disabled"),
        ("minimax-m2.7", ""),
    ] {
        let output = events(
            &provider,
            Chat {
                model: Some(model.to_owned()),
                thinking: (model == "minimax-m4").then(|| Thinking {
                    budget_tokens: 100,
                    effort: Some("low".to_owned()),
                }),
                server_tools: vec![search()],
                messages: vec![Message {
                    role: Role::User,
                    reasoning: None,
                    content: Content::Blocks(vec![Block::Image {
                        media_type: "image/png".to_owned(),
                        data: "AAAA".to_owned(),
                    }]),
                }],
                stream: false,
                ..chat("rust test")
            },
        )
        .await;
        let body = requests.try_recv().unwrap();
        assert_eq!(
            body["model"],
            if model == "minimax-m4" {
                "rust-mapped-effort-model"
            } else {
                model
            }
        );
        assert_eq!(
            body["thinking"]["type"].as_str().unwrap_or_default(),
            expected
        );
        assert_eq!(
            body["reasoning_effort"].as_str(),
            (model == "minimax-m4").then_some("low")
        );
        assert_eq!(
            body["messages"][0]["content"][0]["type"].as_str(),
            (model != "minimax-m2.7").then_some("image_url")
        );
        assert_eq!(body["reasoning_split"], true);
        assert_eq!(body["stream"], false);
        assert!(body.get("tools").is_none());
        assert!(
            matches!(output.last(), Some(Event::Done {usage,..}) if usage.input_tokens == 9 && usage.output_tokens == 6)
        );
    }
    let invalid = provider
        .chat(Chat {
            model: Some("minimax-m9".to_owned()),
            ..chat("rust test")
        })
        .collect::<Vec<_>>()
        .await;
    assert!(matches!(
        invalid.as_slice(),
        [Err(ChatError::Transport(HttpError::InvalidRequest))]
    ));
    assert!(requests.try_recv().is_err());
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured MiniMax credentials for one small live chat request"]
async fn minimax_live_chat_reports_text_and_usage() {
    let provider =
        MiniMax::from_env().unwrap_or_else(|_| panic!("MiniMax configuration unavailable"));
    let output = events(
        &provider,
        Chat {
            stream: true,
            ..chat("Reply with the single word rust.")
        },
    )
    .await;
    assert!(output.iter().any(|event| matches!(event, Event::Text {content} if content.to_ascii_lowercase().contains("rust"))), "MiniMax live chat produced no answer");
    assert!(
        matches!(output.last(), Some(Event::Done {usage,..}) if usage.input_tokens > 0 && usage.output_tokens > 0),
        "MiniMax live chat did not report usage"
    );
}

#[tokio::test]
#[ignore = "requires configured MiniMax credentials for one public web search"]
async fn minimax_live_responses_reports_web_search_and_usage() {
    let provider =
        MiniMax::from_env().unwrap_or_else(|_| panic!("MiniMax configuration unavailable"));
    let output = events(&provider, Chat {
        server_tools: vec![search()],
        stream: true,
        ..chat("Use the web search tool to find NASA's latest press release on its official public website. Report the headline and source URL in one sentence.")
    }).await;
    assert!(
        output
            .iter()
            .any(|event| matches!(event, Event::Text {content} if !content.trim().is_empty())),
        "MiniMax live Responses produced no answer"
    );
    assert!(
        matches!(output.last(), Some(Event::Done {usage,provider:Some(meta)}) if usage.input_tokens > 0 && usage.output_tokens > 0 && usage.web_search_requests.is_some_and(|count| count > 0) && meta.endpoint.as_deref().is_some_and(|endpoint| endpoint.ends_with("/v1/responses"))),
        "MiniMax live Responses did not report a billable web search"
    );
}

#[tokio::test]
async fn minimax_registers_secrets_observes_rate_limits_and_classifies_http_errors() {
    use std::sync::{Arc, Mutex};

    use axum::http::{StatusCode, header};
    use axum::response::IntoResponse;
    use molecule_api::ai::{CacheTtl, RateLimitEvent};
    use molecule_api::secrets::Definitions;

    let definitions = Definitions::default();
    MiniMax::register_secrets(&definitions);
    let def = definitions.get("MINIMAX_API_KEY").unwrap();
    assert!(def.required);

    let (tx, mut rx) = mpsc::unbounded_channel();
    let app =
        Router::new()
            .route(
                "/v1/chat/completions",
                post(
                    move |State(tx): State<mpsc::UnboundedSender<Value>>,
                          Json(body): Json<Value>| async move {
                        tx.send(body.clone()).unwrap();
                        match body["model"].as_str().unwrap_or_default() {
                            "minimax-m4" => (
                                StatusCode::TOO_MANY_REQUESTS,
                                [(header::RETRY_AFTER, "0")],
                                Json(json!({"error":{"type":"rate_limit","message":"slow"}})),
                            )
                                .into_response(),
                            "minimax-m3" => (
                                StatusCode::BAD_REQUEST,
                                Json(json!({"error":{"message":"exceeded token limit"}})),
                            )
                                .into_response(),
                            _ => (StatusCode::BAD_GATEWAY, "bad gateway").into_response(),
                        }
                    },
                ),
            )
            .with_state(tx);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let reports = Arc::new(Mutex::new(Vec::<RateLimitEvent>::new()));
    let captured = reports.clone();
    let provider = MiniMax::new(
        Some("rust-minimax-fixture"),
        MiniMaxOptions {
            base_url,
            ..MiniMaxOptions::default()
        },
    )
    .unwrap()
    .with_rate_limit_observer(Arc::new(move |event| {
        captured.lock().unwrap().push(event.clone())
    }));

    let rate = events(
        &provider,
        Chat {
            system: Some("cached sys".into()),
            cache_ttl: Some(CacheTtl::Default),
            ..chat("hi")
        },
    )
    .await;
    assert!(matches!(
        rate.as_slice(),
        [Event::Error { message, .. }] if message == "AI rate limit exceeded. Please try again shortly."
    ));
    assert_eq!(reports.lock().unwrap().len(), 4);
    let first = rx.try_recv().unwrap();
    assert_eq!(
        first["messages"][0]["content"][0]["cache_control"],
        json!({"type":"ephemeral"})
    );

    let ctx = events(
        &provider,
        Chat {
            model: Some("minimax-m3".into()),
            ..chat("hi")
        },
    )
    .await;
    assert!(matches!(
        ctx.as_slice(),
        [Event::Error { message, .. }] if message.contains("Use /compact")
    ));

    let gw = events(
        &provider,
        Chat {
            model: Some("minimax-m2.5".into()),
            ..chat("hi")
        },
    )
    .await;
    assert!(matches!(
        gw.as_slice(),
        [Event::Error { message, .. }] if message == "AI service error. Please try again."
    ));
    server.abort();
}
