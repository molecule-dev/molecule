use std::{
    num::NonZeroU32,
    path::Path,
    process::Command,
    sync::{Arc, Mutex},
};

use futures_util::stream;
use molecule_api::{
    ai::{AI, AiProvider, Block, Chat, ChatStream, Content, Event},
    bond::Registry,
    http::HttpError,
    ocr::{Input, OcrProvider, Options},
};
use molecule_api_ai_text::ocr::{Config, LlmOcr, system_prompt, user_prompt};
use serde_json::{Value, json};

struct VisionFixture;

impl AiProvider for VisionFixture {
    fn name(&self) -> &str {
        "rust-vision-fixture"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        assert!(params.tools.is_empty() && params.server_tools.is_empty());
        assert!(!params.stream);
        assert_eq!(params.model.as_deref(), Some("rust-vision"));
        assert_eq!(params.temperature, None);
        assert_eq!(params.max_tokens, Some(4096));
        let system = params.system.as_deref().unwrap();
        assert!(
            system.contains("original line breaks") && system.contains("Rust fixture instructions")
        );
        let Content::Blocks(blocks) = &params.messages[0].content else {
            panic!("expected typed content blocks");
        };
        let [Block::Image { media_type, data }, Block::Text { text }] = blocks.as_slice() else {
            panic!("expected an image and an instruction");
        };
        assert_eq!(media_type, "image/png");
        assert_eq!(data, "cnVzdC1wbmc=");
        assert!(text.contains("\"Estonian\""));
        Box::pin(stream::iter([
            Ok(Event::Text {
                content: "```text\nRust OCR".into(),
            }),
            Ok(Event::Text {
                content: "\nTeine rida\n```".into(),
            }),
        ]))
    }
}

#[tokio::test]
async fn llm_ocr_sends_image_language_and_model_without_tools_or_inferred_confidence() {
    let registry = Arc::new(Registry::default());
    let provider = LlmOcr::new(
        &registry,
        Config {
            model: Some("rust-vision".into()),
            language: Some("English".into()),
            instructions: Some("Rust fixture instructions".into()),
            max_output_tokens: NonZeroU32::new(4096),
            ..Config::default()
        },
    )
    .unwrap();
    let options = Options {
        language: Some("Estonian".into()),
    };
    let input = || Input {
        data: b"rust-png",
        mime_type: "image/png",
    };
    assert_eq!(
        provider.recognize(input(), &options).await.unwrap_err(),
        HttpError::InvalidConfiguration
    );
    registry.bond(AI, Arc::new(VisionFixture));
    let result = provider.recognize(input(), &options).await.unwrap();
    assert_eq!(result.text, "Rust OCR\nTeine rida");
    assert_eq!(result.pages[0].page_number, 1);
    assert!(result.pages[0].confidence.is_none());
    assert_eq!(result.pages[0].text, result.text);
}

struct PublishedFixture(Mutex<std::vec::IntoIter<Vec<Event>>>);

impl AiProvider for PublishedFixture {
    fn name(&self) -> &str {
        "rust-published-ocr-fixture"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        assert!(params.model.is_none());
        assert!(params.temperature.is_none());
        assert_eq!(params.max_tokens, Some(1024));
        assert_eq!(
            params.system,
            Some(system_prompt(Some("Use the same line order.")))
        );
        let Content::Blocks(blocks) = &params.messages[0].content else {
            panic!("expected typed OCR input blocks");
        };
        let [Block::Image { media_type, data }, Block::Text { text }] = blocks.as_slice() else {
            panic!("expected an image and an instruction");
        };
        assert_eq!(
            (media_type.as_str(), data.as_str()),
            ("image/png", "cnVzdC1wbmc=")
        );
        assert_eq!(*text, user_prompt(Some("Estonian")));
        Box::pin(stream::iter(
            self.0.lock().unwrap().next().unwrap().into_iter().map(Ok),
        ))
    }
}

#[tokio::test]
#[ignore = "requires the pinned published Molecule OCR provider"]
async fn llm_ocr_matches_published_transcription_and_safe_model_errors() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/ocr-reference.mjs");
    let published = std::env::var_os("MOLECULE_TEST_LLM_OCR_JS_MODULE").unwrap();
    let expected = Command::new("node")
        .arg(fixture)
        .arg(published)
        .output()
        .unwrap();
    assert!(expected.status.success(), "published OCR fixture failed");
    let expected: Value = serde_json::from_slice(&expected.stdout).unwrap();
    let text = |content: &str| Event::Text {
        content: content.to_owned(),
    };
    let events = vec![
        vec![
            text("\u{feff}```text\nRust OCR"),
            text("\nTeine rida\n```\u{feff}"),
        ],
        vec![text("\u{0085}Text\u{0085}")],
        vec![
            text("Incomplete result"),
            Event::Error {
                message: "synthetic private model diagnostic".to_owned(),
                error_key: Some("ai.error.fixture".to_owned()),
            },
        ],
    ];
    let registry = Arc::new(Registry::default());
    let provider = LlmOcr::new(
        &registry,
        Config {
            provider: Some(Arc::new(PublishedFixture(Mutex::new(events.into_iter())))),
            model: Some(String::new()),
            language: Some("Estonian".to_owned()),
            instructions: Some("Use the same line order.".to_owned()),
            ..Config::default()
        },
    )
    .unwrap();
    let provider: &dyn OcrProvider = &provider;
    let input = || Input {
        data: b"rust-png",
        mime_type: "image/png",
    };
    let options = Options::default();
    let first = provider.recognize(input(), &options).await.unwrap();
    let second = provider.recognize(input(), &options).await.unwrap();
    let error = provider
        .recognize_with_details(input(), &options)
        .await
        .unwrap_err();
    assert_eq!(error.kind, HttpError::Unavailable);
    assert!(!format!("{error:?}").contains("synthetic private model diagnostic"));
    assert_eq!(
        json!([first, second, {"errorKey": error.error_key}]),
        expected
    );
}
