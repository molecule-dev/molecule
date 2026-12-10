use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::routing::post;
use axum::{Extension, Json, Router};
use molecule_api::middleware::body::{
    AxumBodyParser, BodyParser, FormBody, JsonOptions, JsonParserFactory, ParsedBody,
    is_multipart_body, is_url_encoded,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;

#[derive(Deserialize)]
struct Fields {
    name: String,
    count: u32,
    flags: Vec<bool>,
}

async fn form(FormBody { value, raw }: FormBody<Fields>) -> Json<Value> {
    Json(
        json!({ "name": value.name, "count": value.count, "flags": value.flags, "bytes": raw.len() }),
    )
}

async fn submit(payload: String) -> (StatusCode, Value) {
    let app = Router::new().route("/form", post(form));
    let response = app
        .oneshot(
            Request::post("/form")
                .header(
                    header::CONTENT_TYPE,
                    "application/x-www-form-urlencoded; charset=UTF-8",
                )
                .body(Body::from(payload))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn form_uses_typed_json_fields_and_preserves_wire_body() {
    let body = "name=ignored&name=Molecule+Rust&count=12&flags=%5Btrue%2Cfalse%5D";
    let (status, value) = submit(body.to_owned()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        value,
        json!({ "name": "Molecule Rust", "count": 12, "flags": [true, false], "bytes": body.len() })
    );
}

#[tokio::test]
async fn form_rejects_malformed_and_oversized_fields() {
    let (status, body) = submit("name=%Z9&count=1&flags=%5B%5D".to_owned()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["errorKey"], "middleware.error.badRequest");
    let (status, body) = submit("name=abc&count=some-text&flags=%5B%5D".to_owned()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["errors"][0]["field"], "count");
    for payload in [
        "name=a&".repeat(101),
        format!("name={}", "a".repeat(1024 * 1024 + 1)),
    ] {
        let (status, body) = submit(payload).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(body["errorKey"], "middleware.error.payloadTooLarge");
    }
}
use std::num::NonZeroUsize;
use std::process::Command;

#[derive(Deserialize)]
struct FormReference {
    cases: Vec<ReferenceCase>,
    media: Vec<MediaCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReferenceCase {
    route: String,
    content_type: String,
    input: Payload,
    status: u16,
    value: Option<Value>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Payload {
    Text(String),
    Length(usize),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MediaCase {
    content_type: Option<String>,
    form: bool,
    multipart: bool,
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_EXPRESS_BODY_JS_MODULE pointing to the published Express provider"]
async fn forms_and_json_factory_match_the_published_express_provider() {
    let module = std::env::var_os("MOLECULE_TEST_EXPRESS_BODY_JS_MODULE")
        .expect("configure the published Express body parser entrypoint");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/express-form-and-json-factory-reference.mjs"
        ))
        .arg(module)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published Express form and JSON factory fixture failed"
    );
    let reference: FormReference = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reference.media.len(), 7);
    for case in reference.media {
        assert_eq!(is_url_encoded(case.content_type.as_deref()), case.form);
        assert_eq!(
            is_multipart_body(case.content_type.as_deref()),
            case.multipart
        );
    }
    assert_eq!(reference.cases.len(), 13);
    for (index, case) in reference.cases.into_iter().enumerate() {
        let parser = match case.route.as_str() {
            "form" | "global" => BodyParser::default(),
            "factory" => AxumBodyParser.create_default(),
            "lenient" => AxumBodyParser.create(JsonOptions {
                strict: false,
                limit: NonZeroUsize::new(512).unwrap(),
                media_types: vec!["application/*+json".to_owned()],
            }),
            _ => panic!("unexpected route in published fixture"),
        };
        let returns_length = matches!(case.route.as_str(), "global" | "factory");
        let router = parser.mount(Router::new().route(
            "/parse",
            post(move |Extension(parsed): Extension<ParsedBody>| async move {
                if returns_length {
                    return Json(json!({"length": parsed.value["text"].as_str().unwrap().len()}));
                }
                Json(parsed.value)
            }),
        ));
        let body = match case.input {
            Payload::Text(text) => text,
            Payload::Length(length) => json!({"text":"r".repeat(length)}).to_string(),
        };
        let response = router
            .oneshot(
                Request::post("/parse")
                    .header(header::CONTENT_TYPE, case.content_type)
                    .header(header::CONTENT_LENGTH, body.len())
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            response.status().as_u16(),
            case.status,
            "published request {index}"
        );
        if let Some(expected) = case.value {
            let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
            let value: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(value, expected, "published request {index}");
        }
    }
}
