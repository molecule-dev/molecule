use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use futures_util::stream;
use molecule_api::{
    ai::{
        AI, AiClient, AiConfig, AiProvider, Block, CacheTtl, Chat, ChatError, ChatStream, Content,
        Event, ImageInputSize, ImageInputTokenEstimate, JsonSchema, Message, ProviderError,
        ProviderHttpRejection, RateLimitEvent, RateLimitUpstreamError, ResponseMeta, Role,
        ServerTool, Speed, StreamStallEvent, StreamStallPhase, Thinking, Tool, ToolChoice, Usage,
        estimate_image_input_tokens,
    },
    bond::{Configure, Registry},
    http::HttpError,
    i18n::{I18N, TranslateOptions, Translator, Values},
    secrets::SecretValue,
};
use serde_json::{Map, from_value, json, to_value};

struct Model(&'static str);

impl AiProvider for Model {
    fn name(&self) -> &str {
        self.0
    }

    fn chat(&self, _: Chat) -> ChatStream<'_> {
        Box::pin(stream::empty())
    }
}

struct Estimate(f64);

impl AiProvider for Estimate {
    fn name(&self) -> &str {
        "rust-metered"
    }

    fn chat(&self, _: Chat) -> ChatStream<'_> {
        Box::pin(stream::empty())
    }

    fn estimate_image_input_tokens(&self, image: ImageInputSize<'_>) -> ImageInputTokenEstimate {
        assert_eq!(image.model, "rust-vision");
        assert_eq!(image.media_type, "image/png");
        ImageInputTokenEstimate::upper_bound(self.0)
    }
}

struct Translations;

impl Translator for Translations {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

#[test]
fn ai_core_distinguishes_missing_and_ambiguous_defaults_in_each_application() {
    let registry = Registry::default();
    let client = AiClient::new(&registry);
    let other = Registry::default();
    let other_client = AiClient::new(&other);
    assert_eq!(
        client.require_provider().err().unwrap(),
        ProviderError::Missing("AI provider not configured. Bond an AI provider first.".to_owned())
    );
    assert_eq!(registry.validate_bonds().unwrap_err().missing, ["ai"]);

    registry.bond_named(AI, "rust-direct", Arc::new(Model("rust-direct")));
    assert_eq!(client.require_provider().unwrap().name(), "rust-direct");
    assert!(client.has_provider(Some("")));
    assert_eq!(registry.validate_bonds().unwrap_err().named_only, ["ai"]);

    registry.reset();
    client
        .set_named_provider("rust-b", Arc::new(Model("rust-b")))
        .unwrap();
    assert!(registry.validate_bonds().is_ok());
    assert_eq!(client.require_provider().unwrap().name(), "rust-b");
    client
        .set_named_provider("rust-a", Arc::new(Model("rust-a")))
        .unwrap();
    assert!(client.provider().is_none());
    assert_eq!(
        client.require_provider().err().unwrap(),
        ProviderError::Ambiguous(
            "Multiple named AI providers are bonded and no default was set. Use getProviderByName(name) to select one."
                .to_owned()
        )
    );
    assert_eq!(client.provider_by_name("rust-a").unwrap().name(), "rust-a");
    assert!(client.has_provider(Some("rust-b")));
    assert!(!client.has_provider(Some("rust-unknown")));
    assert_eq!(
        client.named_providers().into_keys().collect::<Vec<_>>(),
        ["rust-b", "rust-a"]
    );
    assert!(!other_client.has_provider(None));

    registry.bond(I18N, Arc::new(Translations));
    other.bond(I18N, Arc::new(Translations));
    assert_eq!(
        client.require_provider().err().unwrap(),
        ProviderError::Ambiguous("rust-ai.error.ambiguousProvider".to_owned())
    );
    assert_eq!(
        other_client.require_provider().err().unwrap(),
        ProviderError::Missing("rust-ai.error.noProvider".to_owned())
    );

    client
        .set_provider(Arc::new(Model("rust-explicit")))
        .unwrap();
    assert_eq!(client.require_provider().unwrap().name(), "rust-explicit");
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(
        client
            .set_named_provider("rust-a", Arc::new(Model("rust-rejected")))
            .is_err()
    );
    assert!(
        client
            .set_provider(Arc::new(Model("rust-rejected")))
            .is_err()
    );
    assert_eq!(client.provider_by_name("rust-a").unwrap().name(), "rust-a");
    assert_eq!(client.require_provider().unwrap().name(), "rust-explicit");
}

#[test]
fn ai_core_accepts_only_finite_nonnegative_image_token_ceilings() {
    let image = ImageInputSize {
        model: "rust-vision",
        media_type: "image/png",
    };
    assert_eq!(
        to_value(image).unwrap(),
        json!({"model":"rust-vision","mediaType":"image/png"})
    );
    let unknown = json!({"known": false});
    assert_eq!(
        to_value(estimate_image_input_tokens(None, image)).unwrap(),
        unknown
    );
    assert_eq!(
        to_value(estimate_image_input_tokens(
            Some(&Model("rust-legacy")),
            image
        ))
        .unwrap(),
        unknown
    );
    for invalid in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -1.0] {
        assert_eq!(
            to_value(estimate_image_input_tokens(Some(&Estimate(invalid)), image)).unwrap(),
            unknown
        );
    }
    for tokens in [0.0, 2.5, 1024.0] {
        let estimate = estimate_image_input_tokens(Some(&Estimate(tokens)), image);
        assert!(estimate.is_known());
        assert_eq!(estimate.upper_bound_tokens(), Some(tokens));
        assert_eq!(
            to_value(estimate).unwrap(),
            json!({"known": true, "upperBoundTokens": tokens})
        );
    }
    let neg_zero = ImageInputTokenEstimate::upper_bound(-0.0);
    assert!(neg_zero.is_known());
    assert_eq!(neg_zero.upper_bound_tokens(), Some(0.0));
    assert!(!neg_zero.upper_bound_tokens().unwrap().is_sign_negative());
    let round_trip: ImageInputTokenEstimate =
        from_value(json!({"known": true, "upperBoundTokens": 512.0})).unwrap();
    assert_eq!(round_trip.upper_bound_tokens(), Some(512.0));
    let unknown_rt: ImageInputTokenEstimate = from_value(json!({"known": false})).unwrap();
    assert!(!unknown_rt.is_known());
    assert!(
        from_value::<ImageInputTokenEstimate>(json!({"known": true, "upperBoundTokens": -1.0}))
            .is_err()
    );
}

#[test]
fn ai_core_preserves_wire_shapes_and_isolates_observer_panics() {
    let thinking = Thinking {
        budget_tokens: 4096,
        effort: None,
    };
    assert_eq!(
        to_value(&thinking).unwrap(),
        json!({"type": "enabled", "budgetTokens": 4096})
    );
    assert_eq!(
        from_value::<Thinking>(json!({"type": "enabled", "budgetTokens": 4096})).unwrap(),
        thinking
    );
    assert_eq!(
        from_value::<Thinking>(json!({"budgetTokens": 4096})).unwrap(),
        thinking
    );
    let thinking_with_effort = Thinking {
        budget_tokens: 8192,
        effort: Some("high".to_owned()),
    };
    assert_eq!(
        to_value(&thinking_with_effort).unwrap(),
        json!({"type": "enabled", "budgetTokens": 8192, "effort": "high"})
    );
    assert!(from_value::<Thinking>(json!({"type": "disabled", "budgetTokens": 100})).is_err());

    assert_eq!(to_value(&ToolChoice::Auto).unwrap(), json!("auto"));
    assert_eq!(to_value(&ToolChoice::Required).unwrap(), json!("required"));
    assert_eq!(
        to_value(ToolChoice::Named("lookup".to_owned())).unwrap(),
        json!({"type": "tool", "name": "lookup"})
    );
    assert_eq!(
        from_value::<ToolChoice>(json!({"type": "tool", "name": "lookup"})).unwrap(),
        ToolChoice::Named("lookup".to_owned())
    );
    assert!(from_value::<ToolChoice>(json!("none")).is_err());

    assert_eq!(to_value(CacheTtl::Default).unwrap(), json!("ephemeral"));
    assert_eq!(to_value(CacheTtl::FiveMinutes).unwrap(), json!("5m"));
    assert_eq!(to_value(CacheTtl::OneHour).unwrap(), json!("1h"));

    let config = AiConfig {
        default_model: Some("rust-model".to_owned()),
        max_tokens: Some(4096),
        temperature: Some(0.2),
    };
    assert_eq!(
        to_value(&config).unwrap(),
        json!({"defaultModel": "rust-model", "maxTokens": 4096, "temperature": 0.2})
    );
    assert_eq!(to_value(AiConfig::default()).unwrap(), json!({}));

    let schema = JsonSchema {
        schema_type: "object".to_owned(),
        properties: Some(
            [(
                "query".to_owned(),
                JsonSchema {
                    schema_type: "string".to_owned(),
                    description: Some("Search query".to_owned()),
                    ..JsonSchema::default()
                },
            )]
            .into_iter()
            .collect(),
        ),
        required: Some(vec!["query".to_owned()]),
        ..JsonSchema::default()
    };
    let schema_json = to_value(&schema).unwrap();
    assert_eq!(schema_json["type"], "object");
    assert_eq!(schema_json["properties"]["query"]["type"], "string");
    assert_eq!(schema_json["required"], json!(["query"]));

    let tool: Tool = from_value(json!({
        "name": "search",
        "description": "Find entries",
        "inputSchema": {"type": "object"}
    }))
    .unwrap();
    assert_eq!(
        to_value(&tool).unwrap(),
        json!({
            "name": "search",
            "description": "Find entries",
            "parameters": {"type": "object"}
        })
    );

    let mut server_opts = Map::new();
    server_opts.insert("max_uses".to_owned(), json!(3));
    let server_tool = ServerTool {
        kind: "web_search_20250305".to_owned(),
        name: "web_search".to_owned(),
        options: server_opts,
    };
    assert_eq!(
        to_value(&server_tool).unwrap(),
        json!({"type": "web_search_20250305", "name": "web_search", "max_uses": 3})
    );

    let message = Message {
        role: Role::Assistant,
        content: Content::Blocks(vec![
            Block::Text {
                text: "hello".to_owned(),
            },
            Block::Image {
                media_type: "image/png".to_owned(),
                data: "AQID".to_owned(),
            },
            Block::Document {
                media_type: "application/pdf".to_owned(),
                data: "JVBERg==".to_owned(),
                filename: Some("spec.pdf".to_owned()),
            },
            Block::Audio {
                media_type: "audio/mpeg".to_owned(),
                data: "SUQz".to_owned(),
            },
            Block::Video {
                media_type: "video/mp4".to_owned(),
                data: "AAAA".to_owned(),
            },
            Block::ToolUse {
                id: "call_1".to_owned(),
                name: "search".to_owned(),
                input: json!({"q": "rust"}),
                signature: Some("sig_1".to_owned()),
            },
            Block::ToolResult {
                tool_use_id: "call_1".to_owned(),
                content: json!("ok"),
            },
        ]),
        reasoning: Some("checked".to_owned()),
    };
    let message_json = to_value(&message).unwrap();
    assert_eq!(message_json["role"], "assistant");
    assert_eq!(message_json["content"][1]["mediaType"], "image/png");
    assert_eq!(message_json["content"][6]["tool_use_id"], "call_1");
    assert_eq!(from_value::<Message>(message_json).unwrap(), message);

    let usage = Usage {
        input_tokens: 100,
        output_tokens: 50,
        reasoning_output_tokens: Some(20),
        metered_output_tokens: Some(70),
        cache_creation_input_tokens: Some(10),
        cache_read_input_tokens: Some(30),
        web_search_requests: Some(1),
        speed: Some(Speed::Fast),
    };
    let done = Event::Done {
        usage: usage.clone(),
        provider: Some(ResponseMeta {
            request_id: Some("req_1".to_owned()),
            response_id: Some("resp_1".to_owned()),
            trace_id: Some("trace_1".to_owned()),
            model: Some("rust-model".to_owned()),
            endpoint: Some("responses".to_owned()),
        }),
    };
    let done_json = to_value(&done).unwrap();
    assert_eq!(done_json["type"], "done");
    assert_eq!(done_json["usage"]["reasoningOutputTokens"], 20);
    assert_eq!(done_json["usage"]["meteredOutputTokens"], 70);
    assert_eq!(done_json["usage"]["speed"], "fast");
    assert_eq!(from_value::<Event>(done_json).unwrap(), done);

    let keep_alive = Event::KeepAlive;
    assert_eq!(
        to_value(&keep_alive).unwrap(),
        json!({"type": "keep_alive"})
    );
    let err_event = Event::Error {
        message: "upstream failed".to_owned(),
        error_key: Some("ai.error.upstream".to_owned()),
    };
    assert_eq!(
        to_value(&err_event).unwrap(),
        json!({"type": "error", "message": "upstream failed", "errorKey": "ai.error.upstream"})
    );

    let stall = StreamStallEvent {
        provider: "openai".to_owned(),
        model: "gpt-test".to_owned(),
        phase: StreamStallPhase::BeforeContent,
        stall_ms: 15000,
        attempt: 1,
        will_retry: true,
        streamed_chars: 0,
        keep_alives: 2,
    };
    let stall_json = to_value(&stall).unwrap();
    assert_eq!(stall_json["phase"], "before_content");
    assert_eq!(from_value::<StreamStallEvent>(stall_json).unwrap(), stall);

    let rate_limit = RateLimitEvent {
        provider: "openai".to_owned(),
        model: "gpt-test".to_owned(),
        status: 429,
        attempt: 1,
        will_retry: true,
        retry_in_ms: 2000,
        retry_after_seconds: Some(2),
        upstream_error: Some(RateLimitUpstreamError {
            error_type: Some(SecretValue::new("rate_limit_error")),
            message: Some(SecretValue::new("sensitive provider text")),
        }),
    };
    let rl_json = to_value(&rate_limit).unwrap();
    assert!(rl_json.get("upstreamError").is_none());
    assert!(!rl_json.to_string().contains("sensitive provider text"));

    let hits = Arc::new(AtomicUsize::new(0));
    let hits_wait = Arc::clone(&hits);
    let hits_err = Arc::clone(&hits);
    let chat = Chat {
        on_provider_wait: Some(Arc::new(move |_| {
            hits_wait.fetch_add(1, Ordering::SeqCst);
            panic!("observer panic must be isolated");
        })),
        on_provider_http_error: Some(Arc::new(move |_| {
            hits_err.fetch_add(1, Ordering::SeqCst);
            panic!("http observer panic must be isolated");
        })),
        ..Chat::default()
    };
    assert!(format!("{chat:?}").contains("has_on_provider_wait: true"));
    chat.report_provider_wait(&rate_limit);
    chat.report_provider_http_error(&ProviderHttpRejection {
        status: 503,
        detail: Some(SecretValue::new("secret upstream body")),
    });
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    assert_eq!(ChatError::Cancelled.to_string(), "chat request cancelled");
    assert_eq!(
        ChatError::from(HttpError::TimedOut),
        ChatError::Transport(HttpError::TimedOut)
    );
}

#[test]
fn ai_core_explicit_singleton_precedence_and_non_strict_replacement() {
    let registry = Registry::default();
    let client = AiClient::new(&registry);
    assert!(client.named_providers().is_empty());
    assert!(client.provider_by_name("unknown").is_none());

    // Direct multi-named without singleton makes has_provider(None) false
    registry.bond_named(AI, "a", Arc::new(Model("a")));
    registry.bond_named(AI, "b", Arc::new(Model("b")));
    assert!(!client.has_provider(None));
    assert!(client.has_provider(Some("a")));
    assert!(client.has_provider(Some("b")));

    // Explicit singleton set before named providers remains default
    registry.reset();
    client.set_provider(Arc::new(Model("primary"))).unwrap();
    client.set_provider(Arc::new(Model("replaced"))).unwrap();
    assert_eq!(client.require_provider().unwrap().name(), "replaced");
    client
        .set_named_provider("one", Arc::new(Model("one")))
        .unwrap();
    client
        .set_named_provider("two", Arc::new(Model("two")))
        .unwrap();
    assert_eq!(client.require_provider().unwrap().name(), "replaced");
    assert_eq!(client.provider_by_name("one").unwrap().name(), "one");
    assert_eq!(client.provider_by_name("two").unwrap().name(), "two");
}
