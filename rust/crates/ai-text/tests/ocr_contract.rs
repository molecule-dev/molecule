use std::{
    num::NonZeroU32,
    path::Path,
    process::Command,
    sync::{Arc, Mutex},
};

use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::stream;
use molecule_api::{
    ai::{AI, AiProvider, Block, Chat, ChatStream, Content, Event},
    bond::Registry,
    http::HttpError,
    ocr::{Input, OcrProvider, Options},
};
use molecule_api_ai_openai::{OpenAi, Options as OpenAiOptions};
use molecule_api_ai_text::ocr::{Config, LlmOcr, system_prompt, user_prompt};
use serde_json::{Value, json};

struct VisionFixture;

impl AiProvider for VisionFixture {
    fn name(&self) -> &str {
        "rust-vision-fixture"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        assert!(params.tools.is_empty() && params.server_tools.is_empty());
        assert!(params.stream);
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
        assert!(params.stream);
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

struct VisionOptionsFixture {
    bytes: Vec<u8>,
    answer: &'static str,
    model: Option<&'static str>,
    temperature: Option<f64>,
    language: Option<&'static str>,
    max_tokens: u32,
}

impl AiProvider for VisionOptionsFixture {
    fn name(&self) -> &str {
        "rust-options-vision-fixture"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        assert!(params.stream);
        assert_eq!(params.model.as_deref(), self.model);
        assert_eq!(params.temperature, self.temperature);
        assert_eq!(params.max_tokens, Some(self.max_tokens));
        let Content::Blocks(blocks) = &params.messages[0].content else {
            panic!("expected typed OCR input blocks");
        };
        let [Block::Image { media_type, data }, Block::Text { text }] = blocks.as_slice() else {
            panic!("expected an image and an instruction");
        };
        assert_eq!(media_type, "image/png");
        assert!(STANDARD.decode(data).unwrap() == self.bytes);
        assert_eq!(*text, user_prompt(self.language));
        let event = (!self.answer.is_empty()).then(|| {
            Ok(Event::Text {
                content: self.answer.into(),
            })
        });
        Box::pin(stream::iter(event))
    }
}

struct LiveOpenAi(OpenAi);

impl AiProvider for LiveOpenAi {
    fn name(&self) -> &str {
        "openai"
    }

    fn chat(&self, mut params: Chat) -> ChatStream<'_> {
        assert!(params.stream);
        params.request_id = Some(format!("rust-ocr-{}", uuid::Uuid::new_v4()));
        self.0.chat(params)
    }
}

#[tokio::test]
#[ignore = "requires the configured OpenAI vision credential and one synthetic PNG request"]
async fn llm_ocr_live_transcribes_one_synthetic_openai_image() {
    let key = std::env::var("OPENAI_API_KEY").ok();
    assert!(
        key.as_ref().is_some_and(|value| !value.is_empty()),
        "configure the OpenAI credential"
    );
    let openai = OpenAi::new(key.as_deref(), OpenAiOptions::default())
        .unwrap_or_else(|_| panic!("configure the native OpenAI provider"));
    let registry = Arc::new(Registry::default());
    registry.bond(AI, Arc::new(LiveOpenAi(openai)));
    let ocr = LlmOcr::new(
        &registry,
        Config {
            model: Some("gpt-4o-mini".to_owned()),
            max_output_tokens: NonZeroU32::new(128),
            ..Config::default()
        },
    )
    .unwrap();
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../aws-services/tests/fixtures/rust-ocr.png");
    let bytes = std::fs::read(fixture).expect("read the tracked synthetic rust-ocr image");
    let result = ocr
        .recognize(
            Input {
                data: &bytes,
                mime_type: "image/png",
            },
            &Options::default(),
        )
        .await
        .unwrap_or_else(|_| panic!("the OpenAI vision transcription did not succeed"));
    assert!(
        result
            .text
            .to_ascii_uppercase()
            .contains("RUST OCR FIXTURE")
    );
    assert_eq!(result.pages.len(), 1);
    assert_eq!(result.pages[0].page_number, 1);
    assert!(result.pages[0].text == result.text && result.pages[0].confidence.is_none());
}

#[tokio::test]
#[ignore = "requires the pinned published Molecule OCR provider"]
async fn llm_ocr_matches_published_transcription_and_safe_model_errors() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/ocr-reference.mjs");
    let published = std::env::var_os("MOLECULE_TEST_LLM_OCR_JS_MODULE").unwrap();
    let expected = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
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
    let default = LlmOcr::new(&registry, Config::default()).unwrap();
    assert_eq!(default.name(), "llm");
    assert_eq!(
        default.recognize(input(), &options).await.unwrap_err(),
        HttpError::InvalidConfiguration
    );
    let medium = vec![0x52; 16_385];
    registry.bond_named(
        AI,
        "rust-first-vision",
        Arc::new(VisionOptionsFixture {
            bytes: medium.clone(),
            answer: "rust-default",
            model: None,
            temperature: None,
            language: None,
            max_tokens: 8193,
        }),
    );
    let image = |data| Input {
        data,
        mime_type: "image/png",
    };
    let default_result = default.recognize(image(&medium), &options).await.unwrap();
    registry.bond_named(AI, "rust-second-vision", Arc::new(VisionFixture));
    assert_eq!(
        default.recognize(input(), &options).await.unwrap_err(),
        HttpError::InvalidConfiguration
    );
    let large = vec![0x52; 66_001];
    registry.bond(
        AI,
        Arc::new(VisionOptionsFixture {
            bytes: large.clone(),
            answer: "",
            model: None,
            temperature: None,
            language: None,
            max_tokens: 32_000,
        }),
    );
    let empty_result = default.recognize(image(&large), &options).await.unwrap();
    let explicit = LlmOcr::new(
        &registry,
        Config {
            provider: Some(Arc::new(VisionOptionsFixture {
                bytes: b"rust-png".to_vec(),
                answer: "rust-explicit",
                model: Some("rust-vision-model"),
                temperature: Some(0.0),
                language: Some("Estonian"),
                max_tokens: 2048,
            })),
            model: Some("rust-vision-model".to_owned()),
            temperature: Some(0.0),
            max_output_tokens: NonZeroU32::new(2048),
            language: Some("rust-default-language".to_owned()),
            ..Config::default()
        },
    )
    .unwrap();
    let backing = b"!rust-png!";
    let explicit_result = explicit
        .recognize(
            image(&backing[1..backing.len() - 1]),
            &Options {
                language: Some("Estonian".to_owned()),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        json!({
            "results": [first, second, {"errorKey": error.error_key}],
            "defaultResult": default_result,
            "emptyResult": empty_result,
            "explicitResult": explicit_result,
            "prompts": {
                "system": [system_prompt(None), system_prompt(Some("Rust fixture instructions")), system_prompt(Some(""))],
                "user": [user_prompt(None), user_prompt(Some("Estonian")), user_prompt(Some(""))],
            },
        }),
        expected
    );
}
