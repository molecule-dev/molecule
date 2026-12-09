use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use molecule_api::activity::{ActivityEvent, ActivitySink, ActivityStatus, ActivityType};
use molecule_api::bond::Registry;
use molecule_api::logger::{Entry, LOGGER, Logger};
use molecule_api_activity_capture::{HttpSink, HttpSinkOptions};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

type Observed = (String, HeaderMap, Value);

#[derive(Default)]
struct Diagnostics(Mutex<Vec<Value>>);

impl Logger for Diagnostics {
    fn emit(&self, entry: Entry<'_>) {
        self.0
            .lock()
            .unwrap()
            .push(serde_json::to_value(entry).unwrap());
    }
}

async fn ingest(
    State(sender): State<mpsc::UnboundedSender<Observed>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    sender.send((uri.to_string(), headers, payload)).unwrap();
    match uri.path() {
        "/rust-rejected" => StatusCode::BAD_GATEWAY.into_response(),
        "/rust-redirect" => (
            StatusCode::TEMPORARY_REDIRECT,
            [(header::LOCATION, "/rust-should-not-follow")],
        )
            .into_response(),
        _ => StatusCode::NO_CONTENT.into_response(),
    }
}

fn event() -> ActivityEvent {
    ActivityEvent {
        id: "rust-activity-event".to_owned(),
        category: ActivityType::Webhook,
        status: ActivityStatus::Captured,
        recipient: Some("rust-webhook-fixture".to_owned()),
        summary: None,
        payload: Some(json!({"id":"rust-fixture-payload"})),
        result: None,
        timestamp: "2026-01-01T10:00:00.000Z".to_owned(),
    }
}

#[tokio::test]
async fn http_activity_uses_only_configured_ingest_and_is_best_effort() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new().fallback(post(ingest)).with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let registry = Arc::new(Registry::default());
    let diagnostics = Arc::new(Diagnostics::default());
    registry.bond(LOGGER, diagnostics.clone());
    let options = |url: String| HttpSinkOptions {
        url: Some(url),
        token: Some(String::new()),
        app_id: Some(String::new()),
    };
    let unconfigured = HttpSink::for_application(&registry, options(String::new())).unwrap();
    unconfigured.record(event()).await.unwrap();
    assert_eq!(unconfigured.failed_record_count(), 0);
    assert!(requests.try_recv().is_err());

    let sink = HttpSink::new(HttpSinkOptions {
        url: Some(format!("{base}/rust-ingest?source=fixture")),
        token: Some("rust-ingest-fixture".to_owned()),
        app_id: Some("rust-app-fixture".to_owned()),
    })
    .unwrap();
    sink.record(event()).await.unwrap();
    let (uri, headers, payload) = requests.try_recv().unwrap();
    assert_eq!(uri, "/rust-ingest?source=fixture");
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-ingest-fixture");
    assert_eq!(headers["x-molecule-app-id"], "rust-app-fixture");
    assert_eq!(headers[header::CONTENT_TYPE], "application/json");
    assert_eq!(
        payload,
        json!({
            "id":"rust-activity-event", "type":"webhook", "status":"captured",
            "recipient":"rust-webhook-fixture", "payload":{"id":"rust-fixture-payload"},
            "timestamp":"2026-01-01T10:00:00.000Z"
        })
    );
    assert_eq!(sink.failed_record_count(), 0);

    for path in ["/rust-rejected", "/rust-redirect"] {
        let failing =
            HttpSink::for_application(&registry, options(format!("{base}{path}"))).unwrap();
        failing.record(event()).await.unwrap();
        assert_eq!(failing.failed_record_count(), 1);
        let (uri, headers, _) = requests.try_recv().unwrap();
        assert_eq!(uri, path);
        assert!(!headers.contains_key(header::AUTHORIZATION));
        assert!(!headers.contains_key("x-molecule-app-id"));
        assert!(requests.try_recv().is_err());
    }
    let insecure =
        HttpSink::for_application(&registry, options("http://example.test/".to_owned())).unwrap();
    insecure.record(event()).await.unwrap();
    assert_eq!(insecure.failed_record_count(), 1);
    assert_eq!(
        *diagnostics.0.lock().unwrap(),
        [
            json!({"level":"debug","message":"Activity ingest URL is not configured","fields":{}}),
            json!({"level":"warn","message":"Activity event could not be posted","fields":{"status":502}}),
            json!({"level":"warn","message":"Activity event could not be posted","fields":{"status":307}}),
            json!({"level":"warn","message":"Activity event could not be posted","fields":{}}),
        ]
    );
    server.abort();
}
use std::sync::{Arc, Mutex};
