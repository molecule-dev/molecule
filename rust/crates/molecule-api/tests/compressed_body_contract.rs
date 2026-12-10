use std::io::Write as _;
use std::process::Command;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::routing::post;
use axum::{Extension, Json, Router};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use flate2::{Compression, write::GzEncoder};
use molecule_api::middleware::body::{
    AxumBodyParser, BodyParser, JsonParserFactory, MAX_JSON_BYTES, ParsedBody,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;

fn app(parser: &BodyParser) -> Router {
    parser.mount(Router::new().route(
        "/rust-body",
        post(|Extension(parsed): Extension<ParsedBody>| async move {
            let mut body = json!({"value":parsed.value});
            if let Some(raw) = parsed.raw_body_text() {
                body["raw"] = json!(raw);
            }
            Json(body)
        }),
    ))
}

async fn parsed(coding: &str, input: Vec<u8>) -> (StatusCode, Value) {
    parsed_request(
        &BodyParser::default(),
        Request::post("/rust-body")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_ENCODING, coding)
            .header(header::CONTENT_LENGTH, input.len())
            .body(Body::from(input))
            .unwrap(),
    )
    .await
}

async fn parsed_request(parser: &BodyParser, request: Request<Body>) -> (StatusCode, Value) {
    let response = app(parser).oneshot(request).await.unwrap();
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
    let cases: Vec<Case> = oracle(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/express-compressed-body-reference.mjs"
    ));
    assert_eq!(cases.len(), 9);
    for case in cases {
        let (status, value) = parsed(&case.coding, STANDARD.decode(case.input).unwrap()).await;
        assert_eq!(status.as_u16(), case.status, "coding {}", case.coding);
        if let Some(expected) = case.value {
            assert_eq!(value, expected, "coding {}", case.coding);
        }
    }
}

fn oracle<T: serde::de::DeserializeOwned>(fixture: &str) -> T {
    let module = std::env::var_os("MOLECULE_TEST_EXPRESS_BODY_JS_MODULE")
        .expect("configure the published Express body parser entrypoint");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .arg(fixture)
        .arg(module)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published Express body fixture failed"
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CharsetCase {
    factory: bool,
    content_type: String,
    input: String,
    status: u16,
    value: Option<Value>,
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_EXPRESS_BODY_JS_MODULE pointing to the published Express provider"]
async fn json_charset_matches_the_published_express_provider() {
    let cases: Vec<CharsetCase> = oracle(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/express-json-charset-reference.mjs"
    ));
    assert_eq!(cases.len(), 12);
    for case in cases {
        let parser = if case.factory {
            AxumBodyParser.create_default()
        } else {
            BodyParser::default()
        };
        let input = STANDARD.decode(case.input).unwrap();
        let request = Request::post("/rust-body")
            .header(header::CONTENT_TYPE, &case.content_type)
            .header(header::CONTENT_LENGTH, input.len())
            .body(Body::from(input))
            .unwrap();
        let (status, value) = parsed_request(&parser, request).await;
        assert_eq!(
            status.as_u16(),
            case.status,
            "content type {}",
            case.content_type
        );
        if let Some(expected) = case.value {
            assert_eq!(value, expected, "content type {}", case.content_type);
        }
    }
}
