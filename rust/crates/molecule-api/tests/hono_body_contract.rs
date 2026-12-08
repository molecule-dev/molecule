use std::{
    io::Write,
    num::NonZeroUsize,
    path::Path,
    process::{Command, Stdio},
};

use axum::{
    Extension, Json, Router,
    body::{Body, to_bytes},
    extract::Request,
    http::header,
    routing::post,
};
use molecule_api::middleware::body::{BodyParser, JsonOptions, MAX_JSON_BYTES, ParsedBody};
use serde_json::{Value, json};
use tower::ServiceExt;

fn typescript_observations(cases: &[Value]) -> Vec<Value> {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/hono-body-fixture.mjs");
    let mut child = Command::new("node")
        .arg(fixture)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(cases).unwrap())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    serde_json::from_slice(&output.stdout).unwrap()
}

async fn rust_observation(case: &Value) -> Value {
    let options = case["options"].as_object().map(|options| JsonOptions {
        limit: NonZeroUsize::new(options["limit"].as_u64().unwrap() as usize).unwrap(),
        strict: options["strict"].as_bool().unwrap(),
        media_types: vec![options["type"].as_str().unwrap().to_owned()],
    });
    let parser = if case["route"] == true {
        BodyParser::hono_json(options)
    } else {
        BodyParser::hono()
    };
    let mut request = Request::post("/rust-body-contract")
        .header(header::CONTENT_TYPE, case["type"].as_str().unwrap());
    if let Some(length) = case["declaredLength"].as_u64() {
        request = request.header(header::CONTENT_LENGTH, length);
    }
    let router = Router::new().route(
        "/rust-body-contract",
        post(|Extension(body): Extension<ParsedBody>| async { Json(body.value) }),
    );
    let reply = parser
        .mount(router)
        .oneshot(
            request
                .body(Body::from(case["body"].as_str().unwrap().to_owned()))
                .unwrap(),
        )
        .await
        .unwrap();
    let (head, body) = reply.into_parts();
    let response: Value =
        serde_json::from_slice(&to_bytes(body, MAX_JSON_BYTES).await.unwrap()).unwrap();
    json!({"status":head.status.as_u16(),"data":response})
}

#[tokio::test]
async fn hono_body_parser_matches_the_typescript_source_for_wire_formats_and_limits() {
    let cases = [
        json!({"type":"application/json; charset=utf-8","body":"\u{feff}{\"name\":\"rust-雪\"}"}),
        json!({"type":"application/json","body":""}),
        json!({"type":"application/json","body":"null"}),
        json!({"type":"application/json","body":"{\"private\":"}),
        json!({"type":"application/json","body":"{}","declaredLength":MAX_JSON_BYTES + 1}),
        json!({"type":"application/x-www-form-urlencoded","body":"name=old&name=rust+test&count=12&flags=%5Btrue%5D&odd=%Z9"}),
        json!({"type":"application/x-www-form-urlencoded","body":"name=rust","declaredLength":MAX_JSON_BYTES + 1}),
        json!({"type":"application/x-www-form-urlencoded","body":"name=rust&".repeat(101)}),
        json!({"type":"multipart/form-data; boundary=rust-form","body":"--rust-form\r\n..."}),
        json!({"type":"application/json","body":"{}","declaredLength":102_401,"route":true}),
        json!({"type":"application/x-www-form-urlencoded","body":"name=rust","route":true}),
        json!({"type":"application/vnd.rust+json","body":"true","route":true,"options":{"limit":16,"strict":false,"type":"application/*+json"}}),
        json!({"type":"application/vnd.rust+json","body":"{\"too_long\":true}","route":true,"options":{"limit":4,"strict":false,"type":"application/*+json"}}),
    ];
    let expected = typescript_observations(&cases);
    assert_eq!(expected.len(), cases.len());
    for (index, (case, expected)) in cases.iter().zip(expected).enumerate() {
        assert_eq!(
            rust_observation(case).await,
            expected,
            "fixture case {index}"
        );
    }
}

#[tokio::test]
async fn hono_global_parser_preserves_unread_streams_for_route_consumers() {
    let router = Router::new().route(
        "/rust-upload",
        post(
            |Extension(body): Extension<ParsedBody>, request: Request| async move {
                assert!(body.raw.is_none());
                assert_eq!(body.value, json!({}));
                to_bytes(request.into_body(), 100).await.unwrap()
            },
        ),
    );
    let body = "--rust-boundary\r\nfixture";
    let reply = BodyParser::hono()
        .mount(router)
        .oneshot(
            Request::post("/rust-upload")
                .header(
                    header::CONTENT_TYPE,
                    "multipart/form-data; boundary=rust-boundary",
                )
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(to_bytes(reply.into_body(), 100).await.unwrap(), body);
}
