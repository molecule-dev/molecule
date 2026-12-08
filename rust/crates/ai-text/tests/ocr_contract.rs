use std::{num::NonZeroU32, sync::Arc};

use futures_util::stream;
use molecule_api::{
    ai::{AI, AiProvider, Block, Chat, ChatStream, Content, Event},
    bond::Registry,
    http::HttpError,
    ocr::{Input, OcrProvider, Options},
};
use molecule_api_ai_text::ocr::{Config, LlmOcr};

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
