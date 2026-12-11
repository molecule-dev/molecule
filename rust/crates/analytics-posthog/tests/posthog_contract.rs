use std::{
    num::NonZeroUsize,
    path::Path,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use axum::extract::State;
use axum::http::StatusCode;
use axum::{Json, Router, routing::post};
use chrono::DateTime;
use molecule_api::analytics::{Analytics, AnalyticsError, Event, PageView, User};
use molecule_api::http::HttpError;
use molecule_api::secrets::Definitions;
use molecule_api_analytics_posthog::{BufferOptions, Options, PostHog};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use uuid::Uuid;

#[tokio::test]
async fn posthog_preserves_identity_event_and_group_payloads() {
    let definitions = Definitions::default();
    PostHog::register_secrets(&definitions);
    let key = definitions.get("POSTHOG_API_KEY").unwrap();
    assert!(key.required);
    assert_eq!(
        key.help_url.as_deref(),
        Some("https://app.posthog.com/settings/project")
    );
    let host = definitions.get("POSTHOG_HOST").unwrap();
    assert!(!host.required);
    assert_eq!(host.example.as_deref(), Some("https://us.i.posthog.com"));
    let (observed, mut requests) = mpsc::unbounded_channel::<Value>();
    let app = Router::new()
        .route("/batch/", post(ingest))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = PostHog::new(
        Some("rust-fixture-key".to_owned()),
        Options {
            host: host.clone(),
            group_type: "rust-company".to_owned(),
            ..Options::default()
        },
    )
    .unwrap();
    provider
        .identify(User {
            user_id: "rust-user".to_owned(),
            email: None,
            name: Some("Fixture".to_owned()),
            traits: None,
        })
        .await
        .unwrap();
    provider
        .track(Event {
            name: "rust-track".to_owned(),
            anonymous_id: Some("rust-visitor".to_owned()),
            timestamp: Some("2026-03-20T13:45:00.000Z".to_owned()),
            ..Event::default()
        })
        .await
        .unwrap();
    provider
        .page(PageView {
            user_id: Some("rust-user".to_owned()),
            anonymous_id: Some("rust-other".to_owned()),
            path: Some("/rust-home".to_owned()),
            ..PageView::default()
        })
        .await
        .unwrap();
    provider.group("rust-group", None).await.unwrap();
    provider.flush().await.unwrap();
    for event in [
        json!({"event":"$identify","distinct_id":"rust-user","properties":{"$set":{"name":"Fixture"}}}),
        json!({"event":"rust-track","distinct_id":"rust-visitor","properties":{},"timestamp":"2026-03-20T13:45:00.000Z"}),
        json!({"event":"$pageview","distinct_id":"rust-user","properties":{"$pathname":"/rust-home"}}),
        json!({"event":"$groupidentify","distinct_id":"$rust-company_rust-group","properties":{"$group_type":"rust-company","$group_key":"rust-group","$group_set":{}}}),
    ] {
        assert_eq!(
            requests.try_recv().unwrap(),
            json!({"api_key":"rust-fixture-key","batch":[event]})
        );
    }
    assert_eq!(
        provider
            .track(Event {
                name: "rust-rejected".to_owned(),
                ..Event::default()
            })
            .await,
        Err(AnalyticsError::Transport(HttpError::Rejected(400)))
    );
    assert_eq!(
        requests.try_recv().unwrap()["batch"][0]["distinct_id"],
        "anonymous"
    );
    let disabled = PostHog::new(
        None,
        Options {
            host,
            ..Options::default()
        },
    )
    .unwrap();
    disabled.group("rust-disabled", None).await.unwrap();
    assert!(requests.try_recv().is_err());
    server.abort();
}

#[tokio::test]
#[ignore = "requires the pinned published PostHog provider"]
async fn posthog_buffered_provider_matches_published_event_privacy_and_identity() {
    let (observed, mut requests) = mpsc::unbounded_channel::<Value>();
    let app = Router::new()
        .route("/batch/", post(ingest))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = PostHog::buffered(
        Some("rust-fixture-key".into()),
        Options {
            host,
            group_type: "rust-team".into(),
            ..Options::default()
        },
        BufferOptions {
            flush_interval: Duration::ZERO,
            ..BufferOptions::default()
        },
    )
    .unwrap();
    provider
        .identify(User {
            user_id: "rust-test".into(),
            email: None,
            name: Some("Rust Fixture".into()),
            traits: Some(
                serde_json::from_value(json!({"name":"Rust Override","plan":"rust-sample"}))
                    .unwrap(),
            ),
        })
        .await
        .unwrap();
    provider
        .track(Event {
            name: "rust-track".into(),
            anonymous_id: Some("rust-anon".into()),
            timestamp: Some("2026-03-20T14:45:00+01:00".into()),
            properties: Some(
                serde_json::from_value(json!({
                    "distinct_id":"rust-conflict", "$geoip_disable":false,
                    "$is_server":false, "$lib":"ignored", "$lib_version":"ignored",
                }))
                .unwrap(),
            ),
            ..Event::default()
        })
        .await
        .unwrap();
    provider
        .page(PageView {
            path: Some("/rust-public".into()),
            properties: Some(serde_json::from_value(json!({"page_name":"rust-override"})).unwrap()),
            ..PageView::default()
        })
        .await
        .unwrap();
    provider
        .group(
            "rust-group",
            Some(serde_json::from_value(json!({"plan":"rust-sample"})).unwrap()),
        )
        .await
        .unwrap();
    assert!(matches!(
        provider
            .track(Event {
                name: "rust-invalid-time".into(),
                timestamp: Some("invalid time".into()),
                ..Event::default()
            })
            .await,
        Err(AnalyticsError::Transport(HttpError::InvalidRequest)),
    ));
    provider.reset().await.unwrap();
    assert!(requests.try_recv().is_err());
    provider.flush().await.unwrap();
    provider.shutdown().await.unwrap();
    let mut native = requests.try_recv().unwrap();
    assert_eq!(native["api_key"], "rust-fixture-key");
    assert!(requests.try_recv().is_err());
    let events = native["batch"].as_array_mut().unwrap();
    assert_eq!(events.len(), 4);
    let mut ids = std::collections::BTreeSet::new();
    for event in events.iter_mut() {
        let fields = event.as_object_mut().unwrap();
        let id = fields.remove("uuid").unwrap();
        let id = Uuid::parse_str(id.as_str().unwrap()).unwrap();
        assert!(ids.insert(id));
        assert_eq!(id.get_version_num(), 7);
        assert!(DateTime::parse_from_rfc3339(fields["timestamp"].as_str().unwrap()).is_ok());
        if fields["event"] != "rust-track" {
            fields.remove("timestamp");
        }
        let properties = fields["properties"].as_object().unwrap();
        assert_eq!(properties["$lib"], "molecule-rust");
        assert_eq!(properties["$lib_version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(properties["$is_server"], true);
        assert_eq!(properties["$geoip_disable"], true);
        let properties = fields
            .get_mut("properties")
            .unwrap()
            .as_object_mut()
            .unwrap();
        properties.remove("$lib");
        properties.remove("$lib_version");
    }
    let output = tokio::task::spawn_blocking(|| {
        let module = std::env::var_os("MOLECULE_TEST_POSTHOG_JS_MODULE").unwrap();
        let script =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/posthog-provider-reference.mjs");
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(script)
            .arg(module)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        output.status.success(),
        "published PostHog provider fixture failed"
    );
    assert_eq!(
        native,
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    );
    server.abort();
}

#[tokio::test]
async fn buffered_posthog_delivers_threshold_tick_flush_and_shutdown_events() {
    let (observed, mut requests) = mpsc::unbounded_channel::<Value>();
    let app = Router::new()
        .route("/batch/", post(ingest))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let make_event = |name: &str| Event {
        name: name.to_owned(),
        anonymous_id: Some("rust-buffered-visitor".into()),
        ..Event::default()
    };
    let provider = PostHog::buffered(
        Some("rust-fixture-key".into()),
        Options {
            host: host.clone(),
            ..Options::default()
        },
        BufferOptions {
            flush_at: NonZeroUsize::new(2).unwrap(),
            flush_interval: Duration::from_secs(1_800),
            ..BufferOptions::default()
        },
    )
    .unwrap();
    provider.track(make_event("rust-first")).await.unwrap();
    assert!(requests.try_recv().is_err());
    provider.track(make_event("rust-second")).await.unwrap();
    let batch = tokio::time::timeout(Duration::from_secs(5), requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(batch["batch"][0]["event"], "rust-first");
    assert_eq!(batch["batch"][1]["event"], "rust-second");
    assert_eq!(batch["batch"].as_array().unwrap().len(), 2);
    provider.track(make_event("rust-rejected")).await.unwrap();
    assert_eq!(
        provider.flush().await,
        Err(AnalyticsError::Transport(HttpError::Rejected(400)))
    );
    assert_eq!(
        requests.try_recv().unwrap()["batch"][0]["event"],
        "rust-rejected"
    );
    provider.flush().await.unwrap();
    assert!(requests.try_recv().is_err());
    provider.track(make_event("rust-drained")).await.unwrap();
    let (first, second) = tokio::join!(provider.shutdown(), provider.shutdown());
    first.unwrap();
    second.unwrap();
    assert_eq!(
        requests.try_recv().unwrap()["batch"][0]["event"],
        "rust-drained"
    );
    assert_eq!(
        provider.track(make_event("rust-stopped")).await,
        Err(AnalyticsError::Transport(HttpError::Unavailable))
    );

    let interval = Duration::from_millis(200);
    let timed = PostHog::buffered(
        Some("rust-fixture-key".into()),
        Options {
            host,
            ..Options::default()
        },
        BufferOptions {
            flush_interval: interval,
            ..BufferOptions::default()
        },
    )
    .unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    let queued_at = tokio::time::Instant::now();
    timed.track(make_event("rust-timer")).await.unwrap();
    let batch = tokio::time::timeout(Duration::from_secs(5), requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(batch["batch"][0]["event"], "rust-timer");
    assert!(queued_at.elapsed() >= interval);
    timed.shutdown().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn buffered_retry_preserves_event_id_and_enqueue_time() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let failed_once = Arc::new(AtomicBool::new(false));
    let app = Router::new().route(
        "/batch/",
        post(move |Json(payload): Json<Value>| {
            let first = !failed_once.swap(true, Ordering::Relaxed);
            let observed = observed.clone();
            async move {
                observed.send(payload).unwrap();
                if first {
                    StatusCode::SERVICE_UNAVAILABLE
                } else {
                    StatusCode::OK
                }
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = PostHog::buffered(
        Some("rust-fixture-key".into()),
        Options {
            host,
            ..Options::default()
        },
        BufferOptions::default(),
    )
    .unwrap();
    let started = chrono::Utc::now();
    provider
        .track(Event {
            name: "rust-retry".into(),
            ..Event::default()
        })
        .await
        .unwrap();
    let queued = chrono::Utc::now();
    tokio::time::timeout(Duration::from_secs(10), provider.flush())
        .await
        .unwrap()
        .unwrap();
    let original: Value = requests.try_recv().unwrap();
    assert_eq!(original, requests.try_recv().unwrap());
    assert!(requests.try_recv().is_err());
    let record = &original["batch"][0];
    assert_eq!(record["event"], "rust-retry");
    let event_id = Uuid::parse_str(record["uuid"].as_str().unwrap()).unwrap();
    assert_eq!(event_id.get_version_num(), 7);
    let timestamp = DateTime::parse_from_rfc3339(record["timestamp"].as_str().unwrap()).unwrap();
    assert!(
        (started.timestamp_millis()..=queued.timestamp_millis())
            .contains(&timestamp.timestamp_millis())
    );
    provider.shutdown().await.unwrap();
    server.abort();
}

async fn ingest(
    State(sender): State<mpsc::UnboundedSender<Value>>,
    Json(payload): Json<Value>,
) -> StatusCode {
    let status = if payload["batch"][0]["event"] == "rust-rejected" {
        StatusCode::BAD_REQUEST
    } else {
        StatusCode::OK
    };
    sender.send(payload).unwrap();
    status
}

#[tokio::test]
#[ignore = "requires configured PostHog sandbox credentials and writes one rust-* event"]
async fn posthog_live_rust_sandbox_event() {
    assert!(
        std::env::var("POSTHOG_API_KEY").is_ok_and(|key| !key.is_empty()),
        "sandbox project key is missing"
    );
    let provider = PostHog::from_env().unwrap();
    provider
        .track(Event {
            name: "rust-runtime-conformance".to_owned(),
            anonymous_id: Some(format!("rust-{}", Uuid::new_v4())),
            ..Event::default()
        })
        .await
        .unwrap();
    provider.shutdown().await.unwrap();
}
