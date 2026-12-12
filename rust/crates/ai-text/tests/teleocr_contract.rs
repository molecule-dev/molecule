use std::{num::NonZeroU32, path::Path, process::Command, sync::Arc, time::Duration};

use axum::{Json, Router, routing::post};
use futures_util::stream;
use molecule_api::{
    ai::{AI, AiProvider, Chat, ChatStream, Event},
    bond::Registry,
    http::HttpError,
    ocr::{Input, OcrProvider, Options},
};
use molecule_api_ai_openai::{Local, LocalOptions};
use molecule_api_ai_text::teleocr::{
    Config, DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS, DEFAULT_TELEOCR_MODEL, Error, OTSL_TOKENS,
    TELEOCR_LAYOUT_IMAGE_SIZE, TELEOCR_SYSTEM_PROMPT, Task, TeleOcr, convert_otsl_to_html,
    format_formula,
};
use serde_json::{Value, json};

#[tokio::test]
async fn teleocr_sends_fixed_multimodal_prompt_and_rejects_truncated_results() {
    let (_, registry, server) = boot_fixture().await;
    verify_transcription(&registry).await;
    server.abort();
}

async fn boot_fixture() -> (String, Arc<Registry>, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let app = Router::new().route("/v1/chat/completions", post(complete_fixture));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let registry = Arc::new(Registry::default());
    registry.bond(
        AI,
        Arc::new(
            Local::new(
                None,
                LocalOptions {
                    base_url: local_url.clone(),
                    timeout: Duration::from_secs(3),
                    ..LocalOptions::default()
                },
            )
            .unwrap(),
        ),
    );
    (local_url, registry, server)
}

async fn verify_transcription(registry: &Arc<Registry>) -> Value {
    let input = || Input {
        data: b"rust-png",
        mime_type: "image/png",
    };
    let options = Options {
        language: Some("Estonian".into()),
    };
    let provider = TeleOcr::new(
        registry,
        Config {
            model: Some("rust-teleocr-fixture".into()),
            ..Config::default()
        },
    );
    let first = provider.recognize(input(), &options).await.unwrap();
    assert_eq!(first.text, "Rust OCR 文本");
    assert_eq!(first.pages[0].text, first.text);
    assert!(first.pages[0].confidence.is_none());
    let default = TeleOcr::new(registry, Config::default())
        .recognize(
            Input {
                data: b"rust-default-png",
                mime_type: "image/png",
            },
            &Options::default(),
        )
        .await
        .unwrap();

    let provider = TeleOcr::new(
        registry,
        Config {
            model: Some("rust-teleocr-fixture".into()),
            max_output_tokens: NonZeroU32::new(8),
            ..Config::default()
        },
    );
    let error = provider.recognize_text(input()).await.unwrap_err();
    assert!(!format!("{error:?}").contains("Rust OCR 文本"));
    let message = error.to_string();
    let Error::Truncated {
        partial_text,
        max_output_tokens,
    } = error
    else {
        panic!("expected a typed truncation error");
    };
    assert_eq!(max_output_tokens, 8);
    assert_eq!(partial_text, first.text);
    json!({"first": first, "defaultResult": default, "truncation": {"message": message, "partialText": partial_text, "maxOutputTokens": max_output_tokens}})
}

async fn complete_fixture(Json(body): Json<Value>) -> ([(&'static str, &'static str); 1], String) {
    assert_eq!(body["temperature"], 0.0);
    assert_eq!(body["stream"], true);
    assert!(body.get("tools").is_none());
    assert_eq!(body["messages"][0]["role"], "system");
    assert_eq!(body["messages"][0]["content"], TELEOCR_SYSTEM_PROMPT);
    let user = &body["messages"][1];
    assert_eq!(user["role"], "user");
    let image = user["content"][0]["image_url"]["url"].as_str().unwrap();
    if image == "data:image/png;base64,cnVzdC1kZWZhdWx0LXBuZw==" {
        let expected = std::env::var("TELEOCR_MODEL")
            .ok()
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| DEFAULT_TELEOCR_MODEL.to_owned());
        assert!(body["model"] == expected);
    } else {
        assert_eq!(image, "data:image/png;base64,cnVzdC1wbmc=");
        assert_eq!(body["model"], "rust-teleocr-fixture");
    }
    assert_eq!(
        user["content"][1]["text"],
        "Please output the text content from the image."
    );
    let budget = body["max_tokens"].as_u64().unwrap();
    assert!(matches!(budget, 8 | 4096));
    let text = json!({"choices":[{"index":0,"delta":{"content":"\u{feff} Rust OCR 文本\n"},"finish_reason":null}]});
    let done = json!({
        "choices": [{"index":0,"delta":{},"finish_reason": if budget == 8 {"length"} else {"stop"}}],
        "usage": {"prompt_tokens": 20,"completion_tokens": 8,"total_tokens":28},
    });
    (
        [("content-type", "text/event-stream")],
        format!("data: {text}\n\ndata: {done}\n\ndata: [DONE]\n\n"),
    )
}

struct ErrorFixture;

impl AiProvider for ErrorFixture {
    fn name(&self) -> &str {
        "rust-teleocr-error-fixture"
    }

    fn chat(&self, _: Chat) -> ChatStream<'_> {
        Box::pin(stream::iter([Ok(Event::Error {
            message: "rust-synthetic-private-model-detail".to_owned(),
            error_key: Some("ai.error.teleocrFixture".to_owned()),
        })]))
    }
}

#[tokio::test]
#[ignore = "requires the pinned published TeleOCR and local AI providers"]
async fn teleocr_matches_published_streaming_transcription_and_structured_outputs() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/teleocr-reference.mjs");
    let packages = std::env::var_os("MOLECULE_TEST_TELEOCR_JS_MODULES").unwrap();
    let (base, registry, server) = boot_fixture().await;
    let transcription = verify_transcription(&registry).await;
    let refused = TeleOcr::new(
        &registry,
        Config {
            provider: Some(Arc::new(ErrorFixture)),
            ..Config::default()
        },
    );
    let model_error = refused
        .recognize_with_details(
            Input {
                data: b"rust-png",
                mime_type: "image/png",
            },
            &Options::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(model_error.kind, HttpError::Unavailable);
    assert!(!format!("{model_error:?}").contains("rust-synthetic-private-model-detail"));
    let published = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env(
                "TELEOCR_MODEL",
                std::env::var_os("TELEOCR_MODEL").unwrap_or_default(),
            )
            .arg(fixture)
            .arg(packages)
            .arg(base)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        published.status.success(),
        "published TeleOCR fixture failed"
    );
    let published: Value = serde_json::from_slice(&published.stdout).unwrap();
    let tasks = [
        Task::Text,
        Task::Table,
        Task::Formula,
        Task::Code,
        Task::Layout,
        Task::DistortedLayout,
        Task::ScientificFigure,
    ];
    let table_cases = [
        "<fcel>A & 'Rust'<lcel><fcel>B<nl><ucel><xcel><fcel>C",
        "<fcel>\u{feff} Rust <ecel><nl><fcel>B",
        "rust-no-table",
        "<table><tr><th colspan='2'>Rust &amp; OCR</th></tr></table>",
    ];
    let formula_cases = [
        "\\[ a+b \\]",
        "$a+b$",
        "\u{feff}Rust LaTeX",
        "\u{0085}rust\u{0085}",
    ];
    assert_eq!(
        published,
        json!({
            "transcription": transcription,
            "system": TELEOCR_SYSTEM_PROMPT,
            "layoutImageSize": TELEOCR_LAYOUT_IMAGE_SIZE,
            "defaultModel": DEFAULT_TELEOCR_MODEL,
            "defaultMaxOutputTokens": DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS,
            "modelErrorKey": model_error.error_key,
            "tokens": OTSL_TOKENS,
            "prompts": tasks.map(Task::prompt),
            "tables": table_cases.map(convert_otsl_to_html),
            "formulas": formula_cases.map(format_formula),
        })
    );
    server.abort();
}

#[test]
fn teleocr_table_spans_escape_cells_and_allow_only_table_markup() {
    let input = "<fcel>A & 'Rust'<lcel><fcel>B<nl><ucel><xcel><fcel>C";
    assert_eq!(
        convert_otsl_to_html(input),
        "<table><tr><td rowspan=\"2\" colspan=\"2\">A &amp; &#x27;Rust&#x27;</td><td>B</td></tr><tr><td>C</td></tr></table>"
    );
    let raw = r#"<table class="rust-fixture"><tr><td>Valid <img src="https://example.test/rust-remote"> cell</td></tr></table>"#;
    let cleaned = convert_otsl_to_html(raw);
    assert!(cleaned.contains("Valid") && cleaned.contains("cell"));
    assert!(!cleaned.contains("class=") && !cleaned.contains("<img"));
    assert!(convert_otsl_to_html("rust-no-table").is_empty());
    assert_eq!(format_formula(r"\[ a+b \]"), "$$a+b$$");
    assert_eq!(format_formula("$a+b$"), "$a+b$");
    assert_eq!(
        Task::DistortedLayout.prompt(),
        "\nMulti-point Layout Segmentation Analysis."
    );
    assert_eq!(TELEOCR_LAYOUT_IMAGE_SIZE, 1036);
}
