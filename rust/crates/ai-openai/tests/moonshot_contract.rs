use std::collections::BTreeMap;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use futures_util::StreamExt;
use molecule_api::ai::{AiProvider, Chat, Content, Event, Message, Role, ServerTool, Thinking};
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
