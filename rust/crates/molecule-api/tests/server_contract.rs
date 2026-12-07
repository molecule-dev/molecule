use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::routing::post;
use axum::{Json, Router};
use molecule_api::bond::Registry;
use molecule_api::middleware::body::{JsonBody, MAX_JSON_BYTES};
use molecule_api::middleware::cookies::Cookies;
use molecule_api::middleware::cors::Cors;
use molecule_api::server::{self, Readiness};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;

struct Ready(bool);

impl Readiness for Ready {
    fn is_ready(&self) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        Box::pin(async { self.0 })
    }
}

#[derive(Deserialize)]
struct Echo {
    display: String,
}

async fn echo(cookies: Cookies, body: JsonBody<Echo>) -> Json<Value> {
    Json(
        json!({ "display": body.value.display, "rawLength": body.raw.len(), "guest": cookies.get("guest") }),
    )
}

fn app(ready: bool) -> Router {
    server::router(
        Router::new().route("/echo", post(echo)),
        Arc::new(Registry::default()),
        Arc::new(Ready(ready)),
        Cors::new(["https://client.example/app"], false),
    )
}

async fn payload(body: Body) -> Value {
    let bytes = to_bytes(body, MAX_JSON_BYTES).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn health_uses_injected_readiness_but_keeps_liveness_independent() {
    let response = app(false)
        .oneshot(Request::get("/health/ready").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        payload(response.into_body()).await,
        json!({ "status": "unavailable" })
    );
    for (path, ready) in [("/health/live", false), ("/health/ready", true)] {
        let response = app(ready)
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            payload(response.into_body()).await,
            json!({ "status": "ok" })
        );
    }
    let response = app(true)
        .oneshot(Request::get("/health").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let data = payload(response.into_body()).await;
    assert_eq!(data["status"], "ok");
    chrono::DateTime::parse_from_rfc3339(data["timestamp"].as_str().unwrap()).unwrap();
}

#[tokio::test]
async fn credentialed_cors_accepts_exact_origins_and_exposes_authorization() {
    let preflight = Request::builder()
        .method("OPTIONS")
        .uri("/api/echo")
        .header(header::ORIGIN, "https://client.example")
        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
        .header(
            header::ACCESS_CONTROL_REQUEST_HEADERS,
            "authorization,content-type",
        )
        .body(Body::empty())
        .unwrap();
    let response = app(true).oneshot(preflight).await.unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "https://client.example"
    );
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_CREDENTIALS],
        "true"
    );
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS],
        "authorization,content-type"
    );

    for (origin, allowed) in [
        ("https://client.example", true),
        ("https://client.example.bad.test", false),
        ("http://localhost:3000", false),
    ] {
        let request = Request::get("/health/live")
            .header(header::ORIGIN, origin)
            .body(Body::empty())
            .unwrap();
        let response = app(true).oneshot(request).await.unwrap();
        assert_eq!(
            response
                .headers()
                .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN),
            allowed
        );
        if allowed {
            assert_eq!(
                response.headers()[header::ACCESS_CONTROL_EXPOSE_HEADERS],
                "authorization, set-authorization"
            );
        }
    }
}

#[tokio::test]
async fn parsing_preserves_json_bytes_cookies_and_response_shapes() {
    let data = r#"{ "display": "Molecule" }"#;
    let request = Request::post("/api/echo")
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::COOKIE, "guest=j%3A%7B%22id%22%3A1%7D; guest=second")
        .body(Body::from(data))
        .unwrap();
    let response = app(true).oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        payload(response.into_body()).await,
        json!({ "display": "Molecule", "guest": {"id": 1}, "rawLength": data.len() })
    );

    let cases = [
        (
            "application/json",
            r#"{"display":[]}"#.to_owned(),
            StatusCode::BAD_REQUEST,
            None,
        ),
        (
            "application/json",
            r#"{"display":"ok"} invalid"#.to_owned(),
            StatusCode::BAD_REQUEST,
            Some("middleware.error.badRequest"),
        ),
        (
            "text/plain",
            "text".to_owned(),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Some("middleware.error.unsupportedMediaType"),
        ),
        (
            "application/json",
            " ".repeat(MAX_JSON_BYTES + 1),
            StatusCode::PAYLOAD_TOO_LARGE,
            Some("middleware.error.payloadTooLarge"),
        ),
    ];
    for (content_type, body, status, key) in cases {
        let request = Request::post("/api/echo")
            .header(header::CONTENT_TYPE, content_type)
            .body(Body::from(body))
            .unwrap();
        let response = app(true).oneshot(request).await.unwrap();
        assert_eq!(response.status(), status);
        let body = payload(response.into_body()).await;
        assert_eq!(body["errorKey"].as_str(), key);
        if key.is_none() {
            assert_eq!(body["errors"][0]["field"], "display");
        }
    }
}
