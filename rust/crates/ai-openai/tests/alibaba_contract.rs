use std::collections::BTreeMap;

use axum::extract::State;
use axum::http::HeaderMap;
use axum::routing::post;
use axum::{Json, Router};
use futures_util::StreamExt;
use molecule_api::ai::{
    AiProvider, CacheTtl, Chat, Content, Event, Message, Role, ServerTool, Thinking,
};
use molecule_api_ai_openai::{Alibaba, AlibabaOptions};
use serde_json::{Map, Value};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use uuid::Uuid;

fn chat(content: &str) -> Chat {
    Chat {
        messages: vec![Message {
            role: Role::User,
            content: Content::Text(content.to_owned()),
            reasoning: None,
        }],
        request_id: Some(format!("rust-alibaba-{}", Uuid::new_v4())),
        end_user_id: Some("rust-conformance".to_owned()),
        max_tokens: Some(256),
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
) -> ([(&'static str, &'static str); 1], &'static str) {
    sender.send((headers, body)).unwrap();
    (
        [("content-type", "text/event-stream")],
        concat!(
            "data: {\"id\":\"rust-dashscope-fixture\",\"choices\":[{\"delta\":{\"reasoning_content\":\"rust reasoning\",\"content\":\"rust answer\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,\"prompt_tokens_details\":{\"cached_tokens\":4}}}\n\n",
            "data: [DONE]\n\n"
        ),
    )
}

async fn events(provider: &Alibaba, params: Chat) -> Vec<Event> {
    provider
        .chat(params)
        .map(|event| event.unwrap())
        .collect()
        .await
}

#[tokio::test]
async fn alibaba_chat_uses_native_thinking_and_keeps_search_off_compatible_hosts() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/compatible-mode/v1/chat/completions", post(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/compatible-mode", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Alibaba::new(
        Some("rust-dashscope-fixture"),
        AlibabaOptions {
            base_url,
            model_map: BTreeMap::from([("qwen4-max".to_owned(), "rust-qwen-fixture".to_owned())]),
            ..AlibabaOptions::default()
        },
    )
    .unwrap();
    let output = events(
        &provider,
        Chat {
            system: Some("rust system prompt".to_owned()),
            cache_ttl: Some(CacheTtl::Default),
            thinking: Some(Thinking {
                budget_tokens: 100,
                effort: Some("medium".to_owned()),
            }),
            temperature: Some(0.5),
            server_tools: vec![search()],
            stream: true,
            ..chat("rust fixture")
        },
    )
    .await;
    let (headers, body) = requests.try_recv().unwrap();
    assert_eq!(headers["authorization"], "Bearer rust-dashscope-fixture");
    assert!(
        headers["x-mol-request-id"]
            .to_str()
            .unwrap()
            .starts_with("rust-alibaba-")
    );
    assert_eq!(body["user"], "rust-conformance");
    assert_eq!(body["model"], "rust-qwen-fixture");
    assert_eq!(
        body["messages"][0]["content"][0]["cache_control"]["type"],
        "ephemeral"
    );
    assert_eq!(body["enable_thinking"], true);
    assert_eq!(body["thinking_budget"], 100);
    assert!(body.get("temperature").is_none());
    assert!(body.get("reasoning_effort").is_none());
    assert!(body.get("tools").is_none());
    assert!(
        matches!(output.last(), Some(Event::Done {usage,..}) if usage.input_tokens == 6 && usage.cache_read_input_tokens == Some(4) && usage.output_tokens == 5)
    );
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured Alibaba Model Studio credentials for one small live chat request"]
async fn alibaba_live_chat_reports_text_and_usage() {
    let provider =
        Alibaba::from_env().unwrap_or_else(|_| panic!("Alibaba configuration unavailable"));
    let output = events(
        &provider,
        Chat {
            stream: true,
            ..chat("Reply with the single word rust.")
        },
    )
    .await;
    assert!(output.iter().any(|event| matches!(event, Event::Text {content} if content.to_ascii_lowercase().contains("rust"))), "Alibaba live chat produced no answer");
    assert!(
        matches!(output.last(), Some(Event::Done {usage,..}) if usage.input_tokens > 0 && usage.output_tokens > 0),
        "Alibaba live chat did not report usage"
    );
}

#[tokio::test]
#[ignore = "requires configured Alibaba Model Studio credentials for one public web search"]
async fn alibaba_live_responses_reports_web_search_and_usage() {
    let provider =
        Alibaba::from_env().unwrap_or_else(|_| panic!("Alibaba configuration unavailable"));
    let output = events(&provider, Chat {
        server_tools: vec![search()],
        max_tokens: Some(512),
        stream: true,
        ..chat("Use the web search tool to find NASA's latest press release on its official public website. Report the headline and source URL in one sentence.")
    }).await;
    assert!(
        output
            .iter()
            .any(|event| matches!(event, Event::Text {content} if !content.trim().is_empty())),
        "Alibaba live Responses produced no answer"
    );
    assert!(
        matches!(output.last(), Some(Event::Done {usage,provider:Some(meta)}) if usage.input_tokens > 0 && usage.output_tokens > 0 && usage.web_search_requests.is_some_and(|count| count > 0) && meta.endpoint.as_deref().is_some_and(|endpoint| endpoint.ends_with("/v1/responses"))),
        "Alibaba live Responses did not report a billable web search"
    );
}
