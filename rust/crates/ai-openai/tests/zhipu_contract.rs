use std::collections::BTreeMap;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use futures_util::StreamExt;
use molecule_api::ai::{AiProvider, Chat, Content, Event, Message, Role, ServerTool, Thinking};
use molecule_api_ai_openai::{Zhipu, ZhipuOptions};
use serde_json::{Value, json};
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
        request_id: Some(format!("rust-zhipu-{}", Uuid::new_v4())),
        end_user_id: Some("rust-conformance".to_owned()),
        ..Chat::default()
    }
}

fn search() -> ServerTool {
    ServerTool {
        kind: "web_search".to_owned(),
        name: "web_search".to_owned(),
        options: serde_json::Map::new(),
    }
}

async fn reply(
    State(sender): State<mpsc::UnboundedSender<(HeaderMap, Value)>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    sender.send((headers, body.clone())).unwrap();
    if body["model"] == "rust-quota" {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"error":{"code":"1113","message":"rust-sensitive-error-body"}})),
        )
            .into_response();
    }
    if body["model"] == "rust-malformed" {
        return Json(json!({"choices":[{"message":{"tool_calls":[{"id":"rust-call","function":{"name":"lookup","arguments":"{"}}]},"finish_reason":"tool_calls"}]})).into_response();
    }
    if body["model"] == "rust-foreign" {
        return Json(json!({"request_id":"rust-other-request","choices":[{"message":{"content":"rust other response"},"finish_reason":"stop"}]})).into_response();
    }
    if body["stream"] == true {
        return ([("content-type", "text/event-stream")], concat!(
            "data: {\"id\":\"rust-echo\",\"choices\":[{\"delta\":{\"reasoning_content\":\"rust thinking\",\"content\":\"rust response\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"web_search\":[{\"id\":\"rust-one\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":3,\"prompt_tokens_details\":{\"cached_tokens\":4},\"completion_tokens_details\":{\"reasoning_tokens\":2}}}\n\n",
            "data: {\"web_search\":[{\"id\":\"rust-two\"}]}\n\n",
            "data: [DONE]\n\n",
        )).into_response();
    }
    Json(json!({"request_id":body["request_id"],"choices":[{"message":{"content":"rust response"},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":4},"web_search":[{"id":"rust-search-result"}]})).into_response()
}

async fn events(zhipu: &Zhipu, chat: Chat) -> Vec<Event> {
    zhipu.chat(chat).map(|event| event.unwrap()).collect().await
}

#[tokio::test]
async fn zhipu_uses_native_tool_configuration_and_meters_a_search_once() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/api/paas/v4/chat/completions", post(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/api/paas", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let config = || ZhipuOptions {
        base_url: base_url.clone(),
        model_map: BTreeMap::from([("rust-bond".to_owned(), "rust-upstream".to_owned())]),
        ..ZhipuOptions::default()
    };
    assert!(Zhipu::new(None, config()).is_err());
    let provider = Zhipu::new(Some("rust-zhipu-fixture"), config()).unwrap();
    let full = Chat {
        stream: false,
        thinking: Some(Thinking {
            budget_tokens: 9_000,
            effort: None,
        }),
        temperature: Some(0.7),
        server_tools: vec![search()],
        ..chat("rust-bond", "rust fixture")
    };
    let result = events(&provider, full).await;
    let (headers, body) = requests.try_recv().unwrap();
    assert_eq!(headers["authorization"], "Bearer rust-zhipu-fixture");
    assert!(
        headers["x-mol-request-id"]
            .to_str()
            .unwrap()
            .starts_with("rust-zhipu-")
    );
    assert_eq!(body["model"], "rust-upstream");
    assert_eq!(
        body["request_id"],
        headers["x-mol-request-id"].to_str().unwrap()
    );
    assert_eq!(body["user"], "rust-conformance");
    assert_eq!(body["max_completion_tokens"], 4096);
    assert_eq!(body["reasoning_effort"], "high");
    assert!(body.get("temperature").is_none());
    assert_eq!(body["stream"], false);
    assert_eq!(
        body["tools"],
        json!([{"type":"web_search","web_search":{"enable":true,"search_result":true}}])
    );
    assert!(
        matches!(result.last(), Some(Event::Done {usage, ..}) if usage.web_search_requests == Some(1) && usage.cache_read_input_tokens.is_none())
    );

    let result = events(&provider, chat("rust-bond", "rust stream")).await;
    let (_, body) = requests.try_recv().unwrap();
    assert_eq!(body["stream_options"]["include_usage"], true);
    assert!(
        matches!(result.first(), Some(Event::Thinking {content}) if content == "rust thinking")
    );
    assert!(
        matches!(result.last(), Some(Event::Done {usage, provider:Some(meta)}) if usage.web_search_requests == Some(1) && usage.input_tokens == 6 && usage.cache_read_input_tokens == Some(4) && usage.reasoning_output_tokens == Some(2) && meta.endpoint.as_deref() == Some(&format!("{base_url}/v4/chat/completions")))
    );

    let errors = events(&provider, chat("rust-quota", "rust quota")).await;
    assert!(
        matches!(errors.as_slice(), [Event::Error {message,..}] if message.contains("unavailable right now") && !message.contains("rust-sensitive"))
    );
    requests.try_recv().unwrap();
    assert!(requests.try_recv().is_err());
    let malformed = events(
        &provider,
        Chat {
            stream: false,
            ..chat("rust-malformed", "rust malformed")
        },
    )
    .await;
    assert!(matches!(malformed.as_slice(), [Event::Error { .. }]));
    requests.try_recv().unwrap();
    let foreign = events(
        &provider,
        Chat {
            stream: false,
            ..chat("rust-foreign", "rust foreign")
        },
    )
    .await;
    assert!(matches!(foreign.as_slice(), [Event::Error { .. }]));
    requests.try_recv().unwrap();

    let rehosted = Zhipu::new(
        Some("rust-zhipu-fixture"),
        ZhipuOptions {
            supports_server_tools: false,
            ..config()
        },
    )
    .unwrap();
    events(
        &rehosted,
        Chat {
            stream: false,
            server_tools: vec![search()],
            ..chat("rust-bond", "rust rehosted")
        },
    )
    .await;
    let (_, body) = requests.try_recv().unwrap();
    assert!(body.get("tools").is_none());
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured Zhipu sandbox credentials for one public web search"]
async fn zhipu_live_public_search_reports_native_usage() {
    let provider = Zhipu::from_env().unwrap_or_else(|_| panic!("Zhipu configuration unavailable"));
    let config = Chat {
        stream: false,
        max_tokens: Some(256),
        server_tools: vec![search()],
        ..chat(
            "glm-5.3-flash",
            "Search for the official title of the public example.com homepage. Give only the title.",
        )
    };
    let result = events(&provider, config).await;
    assert!(
        result
            .iter()
            .any(|event| matches!(event, Event::Text {content} if !content.trim().is_empty())),
        "Zhipu live search produced no answer"
    );
    assert!(
        matches!(result.last(), Some(Event::Done {usage,..}) if usage.input_tokens > 0 && usage.output_tokens > 0 && usage.web_search_requests == Some(1)),
        "Zhipu did not report native billed search usage"
    );
}

#[tokio::test]
async fn zhipu_registers_secrets_observes_numeric_rate_limits_and_classifies_http_errors() {
    use std::sync::{Arc, Mutex};

    use axum::http::header;
    use molecule_api::ai::RateLimitEvent;
    use molecule_api::secrets::Definitions;

    let definitions = Definitions::default();
    Zhipu::register_secrets(&definitions);
    let def = definitions.get("ZHIPU_API_KEY").unwrap();
    assert!(def.required);

    let app = Router::new().route(
        "/api/paas/v4/chat/completions",
        post(|Json(body): Json<Value>| async move {
            match body["model"].as_str().unwrap_or_default() {
                "rust-rate" => (
                    StatusCode::TOO_MANY_REQUESTS,
                    [(header::RETRY_AFTER, "0")],
                    Json(json!({"error":{"code":1302,"message":"concurrency limit"}})),
                )
                    .into_response(),
                "rust-context" => (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":{"message":"exceeded token limit"}})),
                )
                    .into_response(),
                _ => (StatusCode::BAD_GATEWAY, "bad gateway").into_response(),
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/api/paas", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let reports = Arc::new(Mutex::new(Vec::<RateLimitEvent>::new()));
    let captured = reports.clone();
    let provider = Zhipu::new(
        Some("rust-zhipu-fixture"),
        ZhipuOptions {
            base_url,
            ..ZhipuOptions::default()
        },
    )
    .unwrap()
    .with_rate_limit_observer(Arc::new(move |event| {
        captured.lock().unwrap().push(event.clone())
    }));

    let rate = events(&provider, chat("rust-rate", "hi")).await;
    assert!(matches!(
        rate.as_slice(),
        [Event::Error { message, .. }] if message == "AI rate limit exceeded. Please try again shortly."
    ));
    {
        let reports = reports.lock().unwrap();
        assert_eq!(reports.len(), 4);
        assert_eq!(
            reports[0]
                .upstream_error
                .as_ref()
                .unwrap()
                .error_type
                .as_ref()
                .unwrap()
                .expose(),
            "1302"
        );
    }

    let ctx = events(&provider, chat("rust-context", "hi")).await;
    assert!(matches!(
        ctx.as_slice(),
        [Event::Error { message, .. }] if message.contains("Use /compact")
    ));

    let gw = events(&provider, chat("rust-gw", "hi")).await;
    assert!(matches!(
        gw.as_slice(),
        [Event::Error { message, .. }] if message == "AI service error. Please try again."
    ));
    server.abort();
}
