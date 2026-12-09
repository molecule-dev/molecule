use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};

use async_trait::async_trait;
use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use chrono::Utc;
use molecule_api::activity::{ActivityEvent, ActivitySink, ActivityStatus, ActivityType};
use molecule_api::bond::Registry;
use molecule_api::channel::{
    CHANNEL, ChannelError, ChannelProvider, Content, Features, OutboundMessage, SendResult,
};
use molecule_api::config::{CONFIG, ConfigProvider, Values};
use molecule_api::logger::{Entry, LOGGER, Logger};
use molecule_api::secrets::SecretValue;
use molecule_api_activity_capture::{HttpSink, HttpSinkOptions, setup_from_environment};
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

struct Settings(Mutex<Values>);

impl ConfigProvider for Settings {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.lock().unwrap().get(key).cloned()
    }

    fn get_all(&self) -> Values {
        self.0.lock().unwrap().clone()
    }
}

#[derive(Default)]
struct Delivery(AtomicUsize);

#[async_trait]
impl ChannelProvider for Delivery {
    fn name(&self) -> &str {
        "rust-activity-delivery"
    }

    fn features(&self) -> Features {
        Features {
            text: true,
            ..Features::default()
        }
    }

    async fn send(&self, _: &str, _: &OutboundMessage) -> Result<SendResult, ChannelError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(SendResult {
            message_id: "rust-actual-delivery".to_owned(),
            delivered_at: Utc::now(),
        })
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
async fn setup_activity_uses_app_configuration_for_tee_and_intercept_ingest() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new().fallback(post(ingest)).with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for (name, expected_status, sends) in [("tee", "sent", 1), ("intercept", "captured", 0)] {
        let registry = Arc::new(Registry::default());
        let delivery = Arc::new(Delivery::default());
        registry.bond(CHANNEL, delivery.clone());
        let settings = Arc::new(Settings(Mutex::new(Values::from([
            ("MOLECULE_ACTIVITY_URL".into(), SecretValue::new("")),
            ("MOLECULE_ACTIVITY_MODE".into(), SecretValue::new(name)),
            (
                "MOLECULE_APP_ID".into(),
                SecretValue::new("rust-initial-app"),
            ),
            (
                "MOLECULE_VAULT_TOKEN".into(),
                SecretValue::new("rust-activity-bearer-fixture"),
            ),
        ]))));
        registry.bond(CONFIG, settings.clone());
        assert!(!setup_from_environment(&registry).unwrap());
        assert_eq!(
            registry.get(CHANNEL).unwrap().name(),
            "rust-activity-delivery"
        );
        assert!(requests.try_recv().is_err());
        settings.0.lock().unwrap().insert(
            "MOLECULE_ACTIVITY_URL".into(),
            SecretValue::new(format!("{base}/rust-{name}")),
        );
        assert!(setup_from_environment(&registry).unwrap());
        assert!(!setup_from_environment(&registry).unwrap());
        settings.0.lock().unwrap().insert(
            "MOLECULE_APP_ID".into(),
            SecretValue::new("rust-renewed-app"),
        );
        let provider = registry.get(CHANNEL).unwrap();
        let response = provider
            .send(
                "rust-capture-fixture",
                &OutboundMessage {
                    content: Content::Text {
                        text: "rust-activity-fixture".to_owned(),
                    },
                    attachments: Vec::new(),
                    thread_id: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(delivery.0.load(Ordering::SeqCst), sends);
        assert_eq!(response.message_id == "rust-actual-delivery", sends > 0);
        let (path, headers, report) = requests.try_recv().unwrap();
        assert_eq!(path, format!("/rust-{name}"));
        assert_eq!(headers["x-molecule-app-id"], "rust-renewed-app");
        assert_eq!(
            headers[header::AUTHORIZATION],
            "Bearer rust-activity-bearer-fixture"
        );
        assert_eq!(report["recipient"], "rust-capture-fixture");
        assert_eq!(report["status"], expected_status);
        assert!(requests.try_recv().is_err());
    }
    server.abort();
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
