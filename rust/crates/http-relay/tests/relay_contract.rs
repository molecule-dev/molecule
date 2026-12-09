use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, Request, StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use molecule_api::{
    http::{HttpClient, HttpError},
    secrets::SecretValue,
};
use molecule_api_http_relay::{Config, Relay};
use serde_json::Value;

async fn fixture() -> (
    url::Url,
    Arc<Mutex<Vec<Value>>>,
    tokio::task::JoinHandle<()>,
) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let endpoint = Router::new()
        .route(
            "/api/egress-relay",
            post(
                |State(seen): State<Arc<Mutex<Vec<Value>>>>,
                 headers: HeaderMap,
                 Json(request): Json<Value>| async move {
                    assert_eq!(
                        headers[header::AUTHORIZATION],
                        "Basic cnVzdC1maXh0dXJlOnNhbXBsZQ=="
                    );
                    let path = url::Url::parse(request["url"].as_str().unwrap()).unwrap();
                    seen.lock().unwrap().push(request);
                    match path.path() {
                        "/start" => (
                            [
                                ("x-relay-status", "302"),
                                ("location", "https://rust-external.example.test/end"),
                            ],
                            "",
                        )
                            .into_response(),
                        "/end" => (
                            [
                                ("x-relay-status", "201"),
                                ("content-type", "application/octet-stream"),
                                ("access-control-allow-origin", "*"),
                                ("x-source", "rust-fixture"),
                            ],
                            vec![4u8, 0, 2],
                        )
                            .into_response(),
                        "/outside" => (
                            [
                                ("x-relay-status", "307"),
                                ("location", "https://rust-outside.example.test/item"),
                            ],
                            "",
                        )
                            .into_response(),
                        "/denied" => (
                            StatusCode::FORBIDDEN,
                            [("x-relay-error", "1")],
                            "fixture denied",
                        )
                            .into_response(),
                        "/malformed" => (StatusCode::OK, "fixture missing status").into_response(),
                        _ => StatusCode::NOT_FOUND.into_response(),
                    }
                },
            ),
        )
        .with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = url::Url::parse(&format!(
        "http://{}/api/egress-relay",
        listener.local_addr().unwrap()
    ))
    .unwrap();
    let task = tokio::spawn(async move {
        axum::serve(listener, endpoint).await.unwrap();
    });
    (base, seen, task)
}

fn client(relay_url: url::Url) -> Relay {
    Relay::new(
        Config {
            relay_url,
            destinations: vec![
                "https://rust-upstream.example.test".parse().unwrap(),
                "https://rust-external.example.test".parse().unwrap(),
            ],
            timeout: Duration::from_secs(2),
            max_redirects: 3,
        },
        &SecretValue::new("rust-fixture:sample"),
    )
    .unwrap()
}

#[tokio::test]
async fn relay_translates_the_wire_protocol_and_drops_credentials_across_configured_origins() {
    let (relay_url, seen, task) = fixture().await;
    let http = client(relay_url);
    let initial = Request::post("https://rust-upstream.example.test/start")
        .header("authorization", "fixture-user-bound")
        .header("cookie", "rust-session=fixture")
        .header("x-api-key", "rust-provider-fixture")
        .header("accept", "application/octet-stream")
        .header("connection", "x-local-only")
        .header("x-local-only", "unforwarded")
        .header("content-type", "application/octet-stream")
        .body(vec![0u8, 1, 2])
        .unwrap();
    let response = http.request(initial, None).await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(response.body(), &[4, 0, 2]);
    assert_eq!(response.headers()["x-source"], "rust-fixture");
    assert!(!response.headers().contains_key("x-relay-status"));
    assert!(
        !response
            .headers()
            .contains_key("access-control-allow-origin")
    );
    let requests = seen.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["method"], "POST");
    assert_eq!(requests[0]["bodyBase64"], "AAEC");
    assert_eq!(
        requests[0]["headers"]["authorization"],
        "fixture-user-bound"
    );
    assert!(requests[0]["headers"].get("x-local-only").is_none());
    assert!(requests[0]["headers"].get("x-api-key").is_some());
    assert_eq!(requests[1]["method"], "GET");
    assert!(requests[1].get("bodyBase64").is_none());
    assert!(requests[1]["headers"].get("authorization").is_none());
    assert!(requests[1]["headers"].get("cookie").is_none());
    assert!(requests[1]["headers"].get("x-api-key").is_none());
    assert_eq!(requests[1]["headers"]["accept"], "application/octet-stream");
    assert!(requests[1]["headers"].get("content-type").is_none());
    task.abort();
}

#[tokio::test]
async fn relay_rejects_unknown_destinations_and_preserves_refusal_classification() {
    let (relay_url, seen, task) = fixture().await;
    let http = client(relay_url);
    for (url, expected) in [
        (
            "https://rust-unconfigured.example.test/path",
            HttpError::InvalidRequest,
        ),
        (
            "https://rust-upstream.example.test/outside",
            HttpError::InvalidRequest,
        ),
        (
            "https://rust-upstream.example.test/denied",
            HttpError::Rejected(403),
        ),
        (
            "https://rust-upstream.example.test/malformed",
            HttpError::InvalidResponse,
        ),
    ] {
        assert_eq!(
            http.request(Request::get(url).body(Vec::new()).unwrap(), None)
                .await
                .unwrap_err(),
            expected
        );
    }
    assert_eq!(seen.lock().unwrap().len(), 3);
    task.abort();
}
