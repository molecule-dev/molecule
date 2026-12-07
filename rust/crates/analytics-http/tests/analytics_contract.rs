use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use molecule_api::analytics::{Analytics, Event, PageView, User};
use molecule_api::http::HttpError;
use molecule_api_analytics_http::{Config, HttpAnalytics};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

#[tokio::test]
async fn http_analytics_preserves_wire_events_and_absorbs_delivery_errors() {
    let (observed, mut requests) = mpsc::unbounded_channel::<Value>();
    let app = Router::new()
        .route("/rust-events", post(receive))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/rust-events", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let errors = Arc::new(Mutex::new(Vec::new()));
    let observer = errors.clone();
    let analytics = HttpAnalytics::new(Config {
        endpoint: Some(endpoint),
        source: "rust-fixture".to_owned(),
        on_error: Some(Arc::new(move |error| observer.lock().unwrap().push(error))),
        ..Config::default()
    })
    .unwrap();
    analytics
        .identify(User {
            user_id: "rust-user".to_owned(),
            email: None,
            name: None,
            traits: None,
        })
        .await
        .unwrap();
    analytics
        .track(Event {
            name: "rust-signed-up".to_owned(),
            anonymous_id: Some("rust-visitor".to_owned()),
            properties: Some(
                [("confirmed".to_owned(), json!(true))]
                    .into_iter()
                    .collect(),
            ),
            ..Event::default()
        })
        .await
        .unwrap();
    analytics
        .page(PageView {
            path: Some("/rust-start".to_owned()),
            user_id: Some("rust-user".to_owned()),
            ..PageView::default()
        })
        .await
        .unwrap();
    analytics.group("rust-group", None).await.unwrap();
    for (kind, expected) in [
        ("identify", json!({"userId":"rust-user"})),
        (
            "track",
            json!({"name":"rust-signed-up","anonymousId":"rust-visitor","properties":{"confirmed":true}}),
        ),
        ("page", json!({"path":"/rust-start","userId":"rust-user"})),
        ("group", json!({"groupId":"rust-group"})),
    ] {
        let payload = requests.try_recv().unwrap();
        assert_eq!(payload["kind"], kind);
        assert_eq!(payload["source"], "rust-fixture");
        assert_eq!(payload["event"], expected);
        let stamp = payload["sentAt"].as_str().unwrap();
        assert!(chrono::DateTime::parse_from_rfc3339(stamp).is_ok());
        assert!(stamp.ends_with('Z'));
    }
    assert_eq!(*errors.lock().unwrap(), [HttpError::Rejected(503)]);
    server.abort();
    let _ = server.await;
    analytics
        .track(Event {
            name: "rust-offline".to_owned(),
            ..Event::default()
        })
        .await
        .unwrap();
    assert_eq!(
        *errors.lock().unwrap(),
        [HttpError::Rejected(503), HttpError::Unavailable]
    );
}

async fn receive(
    State(sender): State<mpsc::UnboundedSender<Value>>,
    Json(payload): Json<Value>,
) -> StatusCode {
    let status = if payload["kind"] == "group" {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::NO_CONTENT
    };
    sender.send(payload).unwrap();
    status
}

#[tokio::test]
async fn disabled_analytics_and_invalid_config_never_send() {
    let errors = Arc::new(AtomicUsize::new(0));
    let observed = errors.clone();
    let analytics = HttpAnalytics::new(Config {
        on_error: Some(Arc::new(move |_| {
            observed.fetch_add(1, Ordering::Relaxed);
        })),
        ..Config::default()
    })
    .unwrap();
    analytics.track(Event::default()).await.unwrap();
    analytics.reset().await.unwrap();
    analytics.flush().await.unwrap();
    assert_eq!(errors.load(Ordering::Relaxed), 0);
    for value in [
        "file:///rust",
        "http://rust:fixture@127.0.0.1/",
        "https://example.test/#rust",
    ] {
        assert!(matches!(
            HttpAnalytics::new(Config {
                endpoint: Some(value.to_owned()),
                ..Config::default()
            }),
            Err(HttpError::InvalidConfiguration)
        ));
    }
    assert!(matches!(
        HttpAnalytics::new(Config {
            timeout: Duration::ZERO,
            ..Config::default()
        }),
        Err(HttpError::InvalidConfiguration)
    ));
}

#[tokio::test]
async fn analytics_deadline_releases_a_stalled_request() {
    let app = Router::new().route("/rust-stalled", post(std::future::pending::<StatusCode>));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/rust-stalled", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let errors = Arc::new(Mutex::new(Vec::new()));
    let observed = errors.clone();
    let analytics = HttpAnalytics::new(Config {
        endpoint: Some(endpoint),
        timeout: Duration::from_millis(100),
        on_error: Some(Arc::new(move |error| observed.lock().unwrap().push(error))),
        ..Config::default()
    })
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), analytics.track(Event::default()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(*errors.lock().unwrap(), [HttpError::TimedOut]);
    server.abort();
}
