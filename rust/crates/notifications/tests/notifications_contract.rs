use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Router,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode, header},
    routing::post,
};
use chrono::DateTime;
use hmac::{Hmac, Mac};
use molecule_api::{
    bond::Registry,
    http::HttpError,
    logger::{Entry, LOGGER, Level, Logger},
    notifications::{
        Delivery, DeliveryError, NOTIFICATIONS, Notification, NotificationProvider, notify_all,
    },
    secrets::SecretValue,
};
use molecule_api_notifications::{Slack, Webhook};
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::{
    net::TcpListener,
    sync::{Barrier, mpsc},
};

fn notification() -> Notification {
    Notification {
        subject: "rust-subject".to_owned(),
        body: "rust-body".to_owned(),
        metadata: Some(serde_json::from_value(json!({
            "subject":"rust-metadata-subject", "body":"rust-metadata-body", "timestamp":"rust-metadata-timestamp"
        })).unwrap()),
    }
}

#[derive(Default)]
struct LogEvents(Mutex<Vec<(Level, String)>>);

impl Logger for LogEvents {
    fn emit(&self, entry: Entry<'_>) {
        self.0
            .lock()
            .unwrap()
            .push((entry.level, entry.message.to_owned()));
    }
}

struct Channel {
    barrier: Arc<Barrier>,
    failure: bool,
}

#[async_trait]
impl NotificationProvider for Channel {
    fn name(&self) -> &'static str {
        "rust-channel"
    }

    async fn send(&self, _: &Notification) -> Result<Delivery, DeliveryError> {
        self.barrier.wait().await;
        if self.failure {
            return Err(DeliveryError {
                message: "rust-internal-channel-error".to_owned(),
            });
        }
        Ok(Delivery {
            success: true,
            error: None,
            channel: Some("rust-supplied-channel".to_owned()),
            sent_at: Some("rust-overridden-timestamp".to_owned()),
        })
    }
}

#[tokio::test]
async fn notify_all_runs_channels_concurrently_in_registration_order() {
    let events = Arc::new(LogEvents::default());
    let registry = Registry::default();
    registry.bond(LOGGER, events.clone());
    assert!(notify_all(&registry, &notification()).await.is_empty());
    let barrier = Arc::new(Barrier::new(2));
    registry.bond_named(
        NOTIFICATIONS,
        "rust-z",
        Arc::new(Channel {
            barrier: barrier.clone(),
            failure: true,
        }),
    );
    registry.bond_named(
        NOTIFICATIONS,
        "rust-a",
        Arc::new(Channel {
            barrier: barrier.clone(),
            failure: true,
        }),
    );
    // Replacing a provider must keep its original insertion order.
    registry.bond_named(
        NOTIFICATIONS,
        "rust-z",
        Arc::new(Channel {
            barrier,
            failure: false,
        }),
    );
    let payload = notification();
    let result = tokio::time::timeout(Duration::from_secs(2), notify_all(&registry, &payload))
        .await
        .unwrap();
    assert_eq!(result.len(), 2);
    assert_eq!(result[0].channel.as_deref(), Some("rust-z"));
    assert_eq!(result[1].channel.as_deref(), Some("rust-a"));
    assert!(result[0].success);
    assert!(!result[1].success);
    assert_eq!(
        result[1].error.as_deref(),
        Some("rust-internal-channel-error")
    );
    assert_eq!(result[0].sent_at, result[1].sent_at);
    assert!(DateTime::parse_from_rfc3339(result[0].sent_at.as_deref().unwrap()).is_ok());
    let events = events.0.lock().unwrap();
    assert_eq!(
        events.iter().map(|event| event.0).collect::<Vec<_>>(),
        [Level::Warn, Level::Error]
    );
    assert!(
        events
            .iter()
            .all(|event| !event.1.contains("rust-internal-channel-error"))
    );
}

type Captured = (String, HeaderMap, Bytes);

async fn vendor(
    State(observed): State<mpsc::UnboundedSender<Captured>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    bytes: Bytes,
) -> (StatusCode, &'static str) {
    let target = uri.path_and_query().unwrap().as_str().to_owned();
    observed.send((target, headers, bytes)).unwrap();
    if uri.path() == "/rust-slack" {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            "rust-reply-body-not-for-logging",
        );
    }
    (StatusCode::NO_CONTENT, "")
}

async fn fixture() -> (
    String,
    mpsc::UnboundedReceiver<Captured>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, calls) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/rust-webhook", post(vendor))
        .route("/rust-slack", post(vendor))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, calls, server)
}

#[tokio::test]
async fn webhook_signs_exact_envelope_bytes_and_nests_metadata() {
    let (url, mut calls, server) = fixture().await;
    let url = format!("{url}/rust-webhook?fixture=rust-url-token");
    let provider = Webhook::new(
        Some(&url),
        Some(SecretValue::new("rust-webhook-signature")),
        Duration::from_secs(3),
    )
    .unwrap();
    let result = provider.send(&notification()).await.unwrap();
    assert_eq!(result, Delivery::sent());
    let (target, headers, bytes) = calls.try_recv().unwrap();
    assert_eq!(target, "/rust-webhook?fixture=rust-url-token");
    assert_eq!(headers[header::CONTENT_TYPE], "application/json");
    let mut mac = Hmac::<Sha256>::new_from_slice(b"rust-webhook-signature").unwrap();
    mac.update(&bytes);
    assert_eq!(
        headers["x-signature-256"],
        format!("sha256={}", hex::encode(mac.finalize().into_bytes()))
    );
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["subject"], "rust-subject");
    assert_eq!(body["body"], "rust-body");
    assert_eq!(body["metadata"]["subject"], "rust-metadata-subject");
    assert_eq!(body["metadata"]["timestamp"], "rust-metadata-timestamp");
    assert!(DateTime::parse_from_rfc3339(body["timestamp"].as_str().unwrap()).is_ok());
    let provider = Webhook::new(None, None, Duration::from_secs(3)).unwrap();
    assert_eq!(
        provider.send(&notification()).await.unwrap(),
        Delivery::failed("Webhook URL not configured.")
    );
    assert!(matches!(
        Webhook::new(
            Some("http://example.test/webhook"),
            None,
            Duration::from_secs(3)
        ),
        Err(HttpError::InvalidConfiguration)
    ));
    server.abort();
}

#[tokio::test]
async fn slack_formats_notifications_and_reports_status_without_echoing_credentials() {
    let (url, mut calls, server) = fixture().await;
    let provider = Slack::new(
        Some(&format!("{url}/rust-slack?fixture=rust-slack-token")),
        Duration::from_secs(3),
    )
    .unwrap();
    let result = provider.send(&notification()).await.unwrap();
    assert_eq!(result, Delivery::failed("Slack returned HTTP 429"));
    let (target, headers, bytes) = calls.try_recv().unwrap();
    assert_eq!(target, "/rust-slack?fixture=rust-slack-token");
    assert_eq!(headers[header::CONTENT_TYPE], "application/json");
    assert!(!headers.contains_key("x-signature-256"));
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap(),
        json!({"text":"*rust-subject*\nrust-body"})
    );
    let provider = Slack::new(None, Duration::from_secs(3)).unwrap();
    assert_eq!(
        provider.send(&notification()).await.unwrap(),
        Delivery::failed("Slack webhook URL not configured.")
    );
    server.abort();
}

#[tokio::test]
#[ignore = "sends one prefixed verification message to the configured Slack sandbox webhook"]
async fn slack_notifications_live_sends_one_prefixed_sandbox_record() {
    let webhook = std::env::var("NOTIFICATIONS_SLACK_WEBHOOK_URL")
        .expect("Slack sandbox webhook must be configured");
    let parsed =
        url::Url::parse(&webhook).unwrap_or_else(|_| panic!("Slack webhook URL is invalid"));
    assert_eq!(parsed.scheme(), "https");
    assert_eq!(parsed.host_str(), Some("hooks.slack.com"));
    let provider = Slack::new(Some(&webhook), Duration::from_secs(10)).unwrap();
    let outcome = provider
        .send(&Notification {
            subject: "rust-conformance-webhook".to_owned(),
            body: "Rust notification provider verification".to_owned(),
            metadata: None,
        })
        .await
        .unwrap();
    assert!(
        outcome.success,
        "Slack delivery failed: {:?}",
        outcome.error
    );
}
