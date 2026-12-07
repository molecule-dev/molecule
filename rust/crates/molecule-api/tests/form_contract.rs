use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::routing::post;
use axum::{Json, Router};
use molecule_api::middleware::body::FormBody;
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
