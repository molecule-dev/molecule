use std::sync::Arc;

use async_trait::async_trait;
use futures_util::stream;
use molecule_api::ai::{AI, AiProvider, Chat, ChatError, ChatStream, Content, Event};
use molecule_api::ai_image_generation::{
    Generate, GeneratedImage, GenerationResult, IMAGE_GENERATION, ImageError, ImageProvider,
};
use molecule_api::bond::Registry;
use molecule_api::http::HttpError;
use molecule_api_ai_image_generation_pipeline::{
    DEFAULT_ENHANCE_SYSTEM, EnhanceOptions, GenerationOptions, GenerationStatus, apply_style,
    default_resolve_model, enhance_prompt, run_image_generation,
};
use serde_json::json;

struct ImageFixture;

#[async_trait]
impl ImageProvider for ImageFixture {
    fn name(&self) -> &'static str {
        "fixture"
    }

    async fn generate(&self, params: Generate<'_>) -> Result<GenerationResult, ImageError> {
        assert_eq!(params.size, Some("1024x1024"));
        assert_eq!(params.style, Some("natural"));
        let images = match params.prompt {
            "rust-view, natural light" => {
                assert_eq!(params.model, Some("dall-e-3"));
                vec![GeneratedImage {
                    base64: Some("cnVzdC1pbWFnZQ==".to_owned()),
                    revised_prompt: Some("rust-revised".to_owned()),
                    ..GeneratedImage::default()
                }]
            }
            "rust-url" => {
                assert_eq!(params.model, Some("fixture-provider:rust-brand"));
                vec![GeneratedImage {
                    url: Some("https://images.example.test/rust-output".to_owned()),
                    base64: Some("ignored".to_owned()),
                    ..GeneratedImage::default()
                }]
            }
            "rust-empty" => Vec::new(),
            _ => return Err(HttpError::Rejected(503).into()),
        };
        Ok(GenerationResult {
            images,
            model: params.model.unwrap_or("fixture").to_owned(),
        })
    }
}

#[tokio::test]
async fn generation_pipeline_normalizes_output_and_terminal_states() {
    let registry = Registry::default();
    assert_eq!(apply_style("rust-text", Some("  ")), "rust-text");
    assert_eq!(
        default_resolve_model(Some("gpt-image-2"), "minimax"),
        Some("gpt-image-2")
    );
    assert_eq!(default_resolve_model(Some("rust-brand"), "minimax"), None);
    let queued = run_image_generation(
        &registry,
        GenerationOptions {
            prompt: "rust-queued",
            ..GenerationOptions::default()
        },
    )
    .await;
    assert_eq!(
        serde_json::to_value(queued).unwrap(),
        json!({"imageUrl":null,"revisedPrompt":null,"status":"queued","error":null})
    );
    registry.bond(IMAGE_GENERATION, Arc::new(ImageFixture));
    let image = run_image_generation(
        &registry,
        GenerationOptions {
            prompt: "rust-view",
            model: Some("reverie-print"),
            style_prompt_modifier: Some(" natural light "),
            ..GenerationOptions::default()
        },
    )
    .await;
    assert_eq!(
        serde_json::to_value(image).unwrap(),
        json!({"imageUrl":"data:image/png;base64,cnVzdC1pbWFnZQ==","revisedPrompt":"rust-revised","status":"succeeded","error":null})
    );
    let resolver =
        |model: Option<&str>, provider: &str| model.map(|model| format!("{provider}:{model}"));
    let image = run_image_generation(
        &registry,
        GenerationOptions {
            prompt: "rust-url",
            provider: Some("fixture-provider"),
            model: Some("rust-brand"),
            resolve_model: Some(&resolver),
            ..GenerationOptions::default()
        },
    )
    .await;
    assert_eq!(
        image.image_url.as_deref(),
        Some("https://images.example.test/rust-output")
    );
    assert_eq!(image.status, GenerationStatus::Succeeded);
    let empty = run_image_generation(
        &registry,
        GenerationOptions {
            prompt: "rust-empty",
            ..GenerationOptions::default()
        },
    )
    .await;
    assert_eq!(empty.status, GenerationStatus::Failed);
    assert_eq!(empty.error.as_deref(), Some("Provider returned no image"));
    let error = run_image_generation(
        &registry,
        GenerationOptions {
            prompt: "rust-error",
            ..GenerationOptions::default()
        },
    )
    .await;
    assert_eq!(error.status, GenerationStatus::Failed);
    assert_eq!(
        error.error.as_deref(),
        Some("HTTP endpoint rejected the request (503)")
    );
}

struct ChatFixture(&'static str);

impl AiProvider for ChatFixture {
    fn name(&self) -> &str {
        self.0
    }

    fn chat(&self, request: Chat) -> ChatStream<'_> {
        let Content::Text(prompt) = &request.messages[0].content else {
            panic!("fixture expects text")
        };
        assert_eq!(prompt, "rust-original");
        if self.0 == "named" {
            assert_eq!(request.max_tokens, Some(123));
            assert_eq!(request.temperature, Some(0.25));
            assert_eq!(request.system.as_deref(), Some("rust-system"));
            return Box::pin(stream::iter([
                Ok(Event::Thinking {
                    content: "invisible".to_owned(),
                }),
                Ok(Event::Text {
                    content: "   rust-".to_owned(),
                }),
                Ok(Event::Text {
                    content: "enhanced   ".to_owned(),
                }),
            ]));
        }
        assert_eq!(request.max_tokens, Some(600));
        assert_eq!(request.temperature, Some(0.7));
        assert_eq!(request.system.as_deref(), Some(DEFAULT_ENHANCE_SYSTEM));
        Box::pin(stream::iter([
            Ok(Event::Text {
                content: "discard this partial response".to_owned(),
            }),
            Err(ChatError::Cancelled),
        ]))
    }
}

#[tokio::test]
async fn enhancement_prefers_named_chat_and_falls_back_on_stream_error() {
    let registry = Registry::default();
    let plain = || EnhanceOptions {
        prompt: "rust-original",
        ..EnhanceOptions::default()
    };
    let fallback = enhance_prompt(&registry, plain()).await;
    assert_eq!(
        (fallback.text, fallback.enhanced),
        ("rust-original".to_owned(), false)
    );
    registry.bond(AI, Arc::new(ChatFixture("default")));
    registry.bond_named(AI, "named", Arc::new(ChatFixture("named")));
    let enhanced = enhance_prompt(
        &registry,
        EnhanceOptions {
            prompt: "rust-original",
            provider_name: Some("named"),
            system: Some("rust-system"),
            max_tokens: Some(123),
            temperature: Some(0.25),
        },
    )
    .await;
    assert_eq!(
        (enhanced.text, enhanced.enhanced),
        ("rust-enhanced".to_owned(), true)
    );
    let fallback = enhance_prompt(
        &registry,
        EnhanceOptions {
            provider_name: Some("unknown"),
            ..plain()
        },
    )
    .await;
    assert_eq!(
        (fallback.text, fallback.enhanced),
        ("rust-original".to_owned(), false)
    );
}
