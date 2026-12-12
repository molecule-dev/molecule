use std::{
    io::{Error, Write},
    num::NonZeroUsize,
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
};

use axum::{
    Extension, Json, Router,
    body::{Body, to_bytes},
    extract::Request,
    http::header,
    routing::post,
};
use molecule_api::{
    bond::Registry,
    i18n::{I18N, TranslateOptions, Translator, Values},
    middleware::body::{BodyParser, JsonOptions, MAX_JSON_BYTES, ParsedBody},
};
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
        post(|Extension(body): Extension<ParsedBody>| async move {
            Json(json!({"data": body.value, "rawBody": body.raw_body_text()}))
        }),
    );
    let body = if let Some(body) = case["body"].as_str() {
        Body::from(body.to_owned())
    } else {
        let chunks: Vec<Vec<u8>> = serde_json::from_value(case["rawChunks"].clone()).unwrap();
        Body::from_stream(futures_util::stream::iter(
            chunks.into_iter().map(Ok::<_, Error>),
        ))
    };
    let reply = parser
        .mount(router)
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let (head, body) = reply.into_parts();
    let response: Value =
        serde_json::from_slice(&to_bytes(body, MAX_JSON_BYTES).await.unwrap()).unwrap();
    if head.status.is_success() {
        json!({"status":head.status.as_u16(),"data":response["data"],"rawBody":response["rawBody"]})
    } else {
        json!({"status":head.status.as_u16(),"data":response,"rawBody":null})
    }
}

#[tokio::test]
async fn hono_body_parser_matches_the_typescript_source_for_wire_formats_and_limits() {
    let cases = [
        json!({"type":"application/json; charset=utf-8","body":"\u{feff}{\"name\":\"rust-雪\"}"}),
        json!({"type":"application/json","rawChunks":[b"{\"name\":\"rust-".as_slice(), &[0xe9, 0x9b], &[0xaa], b"\"}"]}),
        json!({"type":"application/json","body":""}),
        json!({"type":"application/json","body":"\u{feff}"}),
        json!({"type":"application/json","body":"null"}),
        json!({"type":"application/json","body":"{\"private\":"}),
        json!({"type":"application/json","body":"{}","declaredLength":MAX_JSON_BYTES + 1}),
        json!({"type":"application/x-www-form-urlencoded","body":"name=old&name=rust+test&count=12&flags=%5Btrue%5D&odd=%Z9"}),
        json!({"type":"application/x-www-form-urlencoded","rawChunks":[b"name=".as_slice(), &[0xc3], b"%A9"]}),
        json!({"type":"application/x-www-form-urlencoded","body":"name=rust","declaredLength":MAX_JSON_BYTES + 1}),
        json!({"type":"application/x-www-form-urlencoded","body":"name=rust&".repeat(101)}),
        json!({"type":"multipart/form-data; boundary=rust-form","body":"--rust-form\r\n..."}),
        json!({"type":"application/json","body":"{}","declaredLength":102_401,"route":true}),
        json!({"type":"application/x-www-form-urlencoded","body":"name=rust","route":true}),
        json!({"type":"application/vnd.rust+json","body":"true","route":true,"options":{"limit":16,"strict":false,"type":"application/*+json"}}),
        json!({"type":"application/vnd.rust+json","body":"{\"too_long\":true}","route":true,"options":{"limit":4,"strict":false,"type":"application/*+json"}}),
        json!({"type":"application/json","body":"{\"rust\":true}","route":true,"options":{"limit":32,"strict":true,"type":" application/json"}}),
        json!({"type":"MULTIPART/FORM-DATA; boundary=rust-form","body":"{\"rust\":true}","route":true,"options":{"limit":32,"strict":true,"type":"*/*"}}),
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

#[tokio::test]
async fn hono_global_parser_uses_bonded_form_error_translation() {
    struct FormTranslations;
    impl Translator for FormTranslations {
        fn translate(
            &self,
            key: &str,
            _: Option<&Values>,
            options: TranslateOptions<'_>,
        ) -> String {
            assert_eq!(key, "middleware.error.payloadTooLarge");
            assert_eq!(options.default_value, Some("The request is too large."));
            "La solicitud es demasiado grande.".to_owned()
        }
    }

    let bonds = Arc::new(Registry::default());
    bonds.bond(I18N, Arc::new(FormTranslations));
    let router = BodyParser::hono()
        .mount(Router::new().route("/rust-form", post(|| async { "unreached" })))
        .layer(Extension(bonds));
    let reply = router
        .oneshot(
            Request::post("/rust-form")
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(Body::from("name=rust&".repeat(101)))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(reply.status(), 413);
    let actual: Value =
        serde_json::from_slice(&to_bytes(reply.into_body(), 512).await.unwrap()).unwrap();
    assert_eq!(
        actual,
        json!({
            "error": "La solicitud es demasiado grande.",
            "errorKey": "middleware.error.payloadTooLarge"
        })
    );
}
