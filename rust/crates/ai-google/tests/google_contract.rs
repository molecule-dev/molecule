use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, Uri};
use axum::routing::post;
use axum::{Json, Router};
use futures_util::StreamExt;
use molecule_api::ai::{
    AiProvider, Block, Chat, Content, Event, Message, Role, ServerTool, Thinking, Tool, ToolChoice,
};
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
