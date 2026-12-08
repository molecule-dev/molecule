use std::{num::NonZeroU32, sync::Arc, time::Duration};

use axum::{Json, Router, routing::post};
use molecule_api::{
    ai::AI,
    bond::Registry,
    ocr::{Input, OcrProvider, Options},
};
use molecule_api_ai_openai::{Local, LocalOptions};
use molecule_api_ai_text::teleocr::{
    Config, Error, TELEOCR_LAYOUT_IMAGE_SIZE, TELEOCR_SYSTEM_PROMPT, Task, TeleOcr,
    convert_otsl_to_html, format_formula,
};
use serde_json::{Value, json};

#[tokio::test]
async fn teleocr_sends_fixed_multimodal_prompt_and_rejects_truncated_results() {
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
                    base_url: local_url,
                    timeout: Duration::from_secs(3),
                    ..LocalOptions::default()
                },
            )
            .unwrap(),
        ),
    );
    let input = || Input {
        data: b"rust-png",
        mime_type: "image/png",
    };
    let options = Options {
        language: Some("Estonian".into()),
    };
    let provider = TeleOcr::new(
        &registry,
        Config {
            model: Some("rust-teleocr-fixture".into()),
            ..Config::default()
        },
    );
    let first = provider.recognize(input(), &options).await.unwrap();
    assert_eq!(first.text, "Rust OCR 文本");
    assert_eq!(first.pages[0].text, first.text);
    assert!(first.pages[0].confidence.is_none());

    let provider = TeleOcr::new(
        &registry,
        Config {
            model: Some("rust-teleocr-fixture".into()),
            max_output_tokens: NonZeroU32::new(8),
            ..Config::default()
        },
    );
    let error = provider.recognize_text(input()).await.unwrap_err();
    assert!(!format!("{error:?}").contains("Rust OCR 文本"));
    let Error::Truncated {
        partial_text,
        max_output_tokens,
    } = error
    else {
        panic!("expected a typed truncation error");
    };
    assert_eq!(max_output_tokens, 8);
    assert_eq!(partial_text, first.text);
    server.abort();
}

async fn complete_fixture(Json(body): Json<Value>) -> Json<Value> {
    assert_eq!(body["model"], "rust-teleocr-fixture");
    assert_eq!(body["temperature"], 0.0);
    assert!(!body["stream"].as_bool().unwrap_or(false));
    assert!(body.get("tools").is_none());
    assert_eq!(body["messages"][0]["role"], "system");
    assert_eq!(body["messages"][0]["content"], TELEOCR_SYSTEM_PROMPT);
    let user = &body["messages"][1];
    assert_eq!(user["role"], "user");
    assert_eq!(
        user["content"][0]["image_url"]["url"],
        "data:image/png;base64,cnVzdC1wbmc="
    );
    assert_eq!(
        user["content"][1]["text"],
        "Please output the text content from the image."
    );
    let budget = body["max_tokens"].as_u64().unwrap();
    assert!(matches!(budget, 8 | 4096));
    Json(json!({
        "choices": [{"message":{"content":"  Rust OCR 文本\n"}, "finish_reason": if budget == 8 {"length"} else {"stop"}}],
        "usage": {"prompt_tokens": 20, "completion_tokens": 8},
    }))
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
