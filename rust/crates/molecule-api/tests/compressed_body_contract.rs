use std::io::Write as _;
use std::process::Command;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::routing::post;
use axum::{Extension, Json, Router};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use flate2::{Compression, write::GzEncoder};
use molecule_api::middleware::body::{BodyParser, MAX_JSON_BYTES, ParsedBody};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;

fn app() -> Router {
    BodyParser::default().mount(Router::new().route(
        "/rust-body",
        post(|Extension(parsed): Extension<ParsedBody>| async move {
            Json(json!({"value":parsed.value,"raw":parsed.raw_body_text()}))
        }),
    ))
}

async fn parsed(coding: &str, input: Vec<u8>) -> (StatusCode, Value) {
    let response = app()
        .oneshot(
            Request::post("/rust-body")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CONTENT_ENCODING, coding)
                .header(header::CONTENT_LENGTH, input.len())
                .body(Body::from(input))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), MAX_JSON_BYTES)
        .await
        .unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

fn gzip(input: &[u8]) -> Vec<u8> {
    let mut compressed = GzEncoder::new(Vec::new(), Compression::fast());
    compressed.write_all(input).unwrap();
    compressed.finish().unwrap()
}

#[tokio::test]
async fn compressed_json_preserves_decoded_body_and_bounds_the_decoded_size() {
    let body = json!({"text":"rust snow 雪","present":true});
    let raw = body.to_string();
    let input = gzip(raw.as_bytes());
    assert_eq!(
        parsed("GZIP", input.clone()).await,
        (StatusCode::OK, json!({"value":body,"raw":raw})),
    );
    let too_large = json!({"text":"r".repeat(MAX_JSON_BYTES)}).to_string();
    let failures = [
        (
            "gzip",
            gzip(too_large.as_bytes()),
            StatusCode::PAYLOAD_TOO_LARGE,
            "middleware.error.payloadTooLarge",
        ),
        (
            "gzip",
            input[..input.len() - 4].to_vec(),
            StatusCode::BAD_REQUEST,
            "middleware.error.badRequest",
        ),
        (
            "gzip, identity",
            input,
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "middleware.error.unsupportedMediaType",
        ),
    ];
    for (coding, input, status, error) in failures {
        let (actual, body) = parsed(coding, input).await;
        assert_eq!(actual, status);
        assert_eq!(body["errorKey"], error);
    }
}

#[derive(Deserialize)]
struct Case {
    coding: String,
    input: String,
    status: u16,
    value: Option<Value>,
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_EXPRESS_BODY_JS_MODULE pointing to the published Express provider"]
async fn compressed_json_matches_the_published_express_provider() {
    let module = std::env::var_os("MOLECULE_TEST_EXPRESS_BODY_JS_MODULE")
        .expect("configure the published Express body parser entrypoint");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/express-compressed-body-reference.mjs"
        ))
        .arg(module)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published Express body fixture failed"
    );
    let cases: Vec<Case> = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(cases.len(), 9);
    for case in cases {
        let (status, value) = parsed(&case.coding, STANDARD.decode(case.input).unwrap()).await;
        assert_eq!(status.as_u16(), case.status, "coding {}", case.coding);
        if let Some(expected) = case.value {
            assert_eq!(value, expected, "coding {}", case.coding);
        }
    }
}
