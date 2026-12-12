use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use std::{path::Path, process::Command};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::{Json, Router, routing::post};
use molecule_api::analytics::{Analytics, AnalyticsError, Event, PageView, Properties, User};
use molecule_api::bond::Registry;
use molecule_api::config::{CONFIG, ConfigProvider, Values};
use molecule_api::http::HttpError;
use molecule_api::logger::{Entry, Level, Logger};
use molecule_api::secrets::SecretValue;
use molecule_api_analytics_axiom::{
    Axiom, AxiomLogger, ByteLimits, IngestStats, LogArgument, LogFieldsMode, LoggerOptions,
    Options, split_log_args,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use uuid::Uuid;

#[derive(Clone)]
struct Fixture {
    observed: mpsc::UnboundedSender<Vec<Value>>,
    calls: Arc<AtomicUsize>,
}

#[derive(Default)]
struct LocalLogs(Mutex<Vec<(Level, String)>>);

fn raw_record(value: Value) -> Properties {
    serde_json::from_value(value).unwrap()
}

fn counters(stats: IngestStats) -> Value {
    json!({"queued":stats.queued,"sent":stats.sent,"dropped":stats.dropped,"pending":stats.pending})
}

#[tokio::test]
#[ignore = "requires the pinned published Axiom analytics and logger providers"]
async fn axiom_analytics_and_logger_match_published_event_shapes() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new().route(
        "/v1/ingest/rust-provider-events",
        post(move |headers: HeaderMap, body: String| {
            let observed = observed.clone();
            async move {
                assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-fixture-token");
                assert_eq!(headers["x-axiom-org-id"], "rust-fixture-org");
                assert_eq!(headers[header::CONTENT_TYPE], "application/x-ndjson");
                let rows: Vec<Value> = body
                    .lines()
                    .map(|row| serde_json::from_str(row).unwrap())
                    .collect();
                let count = rows.len();
                observed.send(rows).unwrap();
                Json(json!({"ingested": count, "failed": 0}))
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (provider, worker) = Axiom::start(Options {
        token: "rust-fixture-token".into(),
        dataset: "rust-provider-events".into(),
        organization: Some("rust-fixture-org".into()),
        edge_endpoint: Some(endpoint.clone()),
        stamp: raw_record(json!({"service":"rust-api","env":"rust-stamp"})),
        flush_interval: Duration::from_secs(60),
        ..Options::default()
    })
    .unwrap();
    let provider = Arc::new(provider);
    provider
        .identify(User {
            user_id: "rust-user".into(),
            email: None,
            name: Some("Rust Fixture".into()),
            traits: Some(raw_record(
                json!({"email":"discard","empty":"","project":"rust-shapes","active":false}),
            )),
        })
        .await
        .unwrap();
    provider
        .track(Event {
            name: "rust-property-update".into(),
            anonymous_id: Some("rust-visitor".into()),
            timestamp: Some("2026-01-02T03:04:05.000Z".into()),
            properties: Some(raw_record(json!({"empty":"","count":0}))),
            ..Event::default()
        })
        .await
        .unwrap();
    provider
        .page(PageView {
            name: Some("rust-settings".into()),
            properties: Some(raw_record(
                json!({"name":"discard","url":"discard","empty":"","count":0}),
            )),
            ..PageView::default()
        })
        .await
        .unwrap();
    provider
        .group("rust-team", Some(raw_record(json!({"empty":"","count":0}))))
        .await
        .unwrap();
    provider.flush().await.unwrap();

    let inner = Arc::new(LocalLogs::default());
    let logger = AxiomLogger::new(
        provider.clone(),
        LoggerOptions {
            inner: Some(inner.clone()),
            level: Level::Warn,
            ..LoggerOptions::default()
        },
    );
    logger.emit_args(
        Level::Debug,
        [LogArgument::Value(&json!("rust-local-only"))],
    );
    logger.emit_args(
        Level::Warn,
        [
            LogArgument::Value(&json!("rust-log")),
            LogArgument::Value(&json!(0.0000001)),
            LogArgument::Value(&json!({"kind":"rust-fixture","count":0})),
            LogArgument::Value(&json!([null, true])),
        ],
    );
    let object_logger = AxiomLogger::new(
        provider.clone(),
        LoggerOptions {
            inner: None,
            fields_mode: LogFieldsMode::Object,
            ..LoggerOptions::default()
        },
    );
    object_logger.emit_args(
        Level::Info,
        [LogArgument::Value(&json!({"kind":"rust-object-only"}))],
    );
    logger.flush().await.unwrap();
    assert_eq!(provider.stats().sent, 6);
    logger.shutdown(Duration::from_secs(2)).await.unwrap();
    worker.unwrap().await.unwrap().unwrap();

    let published = tokio::task::spawn_blocking(move || {
        let modules = std::env::var_os("MOLECULE_TEST_AXIOM_PROVIDERS_JS_MODULES").unwrap();
        let fixture =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/provider-api-reference.mjs");
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(fixture)
            .arg(modules)
            .arg(endpoint)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        published.status.success(),
        "published Axiom logger and analytics fixture failed"
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&published.stdout).unwrap(),
        json!(*inner.0.lock().unwrap()),
    );
    let normalize = |mut record: Value| {
        let time = record.as_object_mut().unwrap().remove("_time").unwrap();
        assert!(chrono::DateTime::parse_from_rfc3339(time.as_str().unwrap()).is_ok());
        if record["event"] == "rust-property-update" {
            assert_eq!(time, "2026-01-02T03:04:05.000Z");
        }
        if let Some(fields) = record["fields"].as_str() {
            record["fields"] = serde_json::from_str(fields).unwrap();
        }
        record
    };
    let received: Vec<Value> = std::iter::from_fn(|| requests.try_recv().ok())
        .flatten()
        .map(normalize)
        .collect();
    assert_eq!(received.len(), 12);
    assert_eq!(received[..6], received[6..]);
    assert_eq!(
        received[0]["properties"],
        json!({"name":"Rust Fixture","project":"rust-shapes","active":false})
    );
    assert_eq!(received[4]["message"], "rust-log 1e-7");
    assert_eq!(received[5]["message"], "");
    server.abort();
}

#[tokio::test]
#[ignore = "requires the exact published Axiom ingester"]
async fn axiom_raw_ingest_matches_published_stamping_filter_and_counters() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new().route(
        "/v1/ingest/rust-raw-events",
        post(move |headers: HeaderMap, body: String| {
            let observed = observed.clone();
            async move {
                assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-fixture-token");
                assert_eq!(headers[header::CONTENT_TYPE], "application/x-ndjson");
                let rows: Vec<Value> = body
                    .lines()
                    .map(|row| serde_json::from_str(row).unwrap())
                    .collect();
                assert_eq!(rows.len(), 2);
                observed.send(rows).unwrap();
                Json(json!({"ingested": 2, "failed": 0}))
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (provider, worker) = Axiom::start(Options {
        token: "rust-fixture-token".into(),
        dataset: "rust-raw-events".into(),
        edge_endpoint: Some(endpoint.clone()),
        stamp: raw_record(json!({"env":"rust-stamp","service":"rust-api"})),
        flush_interval: Duration::from_secs(60),
        ..Options::default()
    })
    .unwrap();
    let provider = provider.with_event_transform(|mut record| {
        if record.get("skip").and_then(Value::as_bool) == Some(true) {
            return None;
        }
        assert_eq!(record["service"], "rust-api");
        assert!(record["_time"].is_string());
        record.insert("value".into(), "[redacted]".into());
        Some(record)
    });
    provider.ingest(raw_record(json!({
        "event":"rust-explicit-time","_time":"2026-01-02T03:04:05.000Z",
        "env":"rust-event","empty":"","value":"rust-placeholder"
    })));
    provider.ingest(raw_record(
        json!({"event":"rust-generated-time","value":"rust-placeholder"}),
    ));
    provider.ingest(raw_record(json!({"event":"rust-filtered","skip":true})));
    provider.flush().await.unwrap();
    let after_flush = counters(provider.stats());
    provider.shutdown(Duration::from_secs(2)).await.unwrap();
    provider.ingest(raw_record(json!({"event":"rust-closed"})));
    let actual = json!({"afterFlush":after_flush,"afterClose":counters(provider.stats())});
    worker.unwrap().await.unwrap().unwrap();

    let published = tokio::task::spawn_blocking(move || {
        let module = std::env::var_os("MOLECULE_TEST_AXIOM_JS_MODULE").unwrap();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/raw-records-reference.mjs");
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(fixture)
            .arg(module)
            .arg(endpoint)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        published.status.success(),
        "published raw Axiom fixture failed"
    );
    assert_eq!(
        actual,
        serde_json::from_slice::<Value>(&published.stdout).unwrap()
    );
    assert_eq!(
        actual["afterFlush"],
        json!({"queued":2,"sent":2,"dropped":0,"pending":0})
    );
    assert_eq!(actual["afterClose"]["dropped"], 1);
    let normalized = |mut rows: Vec<Value>| {
        let generated = rows[1].as_object_mut().unwrap().remove("_time").unwrap();
        assert!(chrono::DateTime::parse_from_rfc3339(generated.as_str().unwrap()).is_ok());
        rows
    };
    let native = normalized(requests.try_recv().unwrap());
    assert_eq!(native, normalized(requests.try_recv().unwrap()));
    assert_eq!(native[0]["empty"], "");
    assert_eq!(native[0]["env"], "rust-event");
    assert_eq!(native[0]["_time"], "2026-01-02T03:04:05.000Z");
    assert_eq!(native[0]["value"], "[redacted]");
    assert!(requests.try_recv().is_err());
    server.abort();
}

#[tokio::test]
#[ignore = "requires the exact published Axiom analytics provider"]
async fn axiom_matches_published_rejected_record_counts_on_loopback() {
    let calls = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route("/v1/ingest/rust-acknowledgments", post(
            |State(calls): State<Arc<AtomicUsize>>, headers: HeaderMap, body: String| async move {
                assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-fixture-token");
                assert_eq!(headers[header::CONTENT_TYPE], "application/x-ndjson");
                let records: Vec<Value> = body.lines().map(|row| serde_json::from_str(row).unwrap()).collect();
                assert_eq!(records.len(), 3);
                assert!(records.iter().all(|record| record["kind"] == "log" && record["message"] == "rust-fixture-log"));
                let failed = match calls.fetch_add(1, Ordering::Relaxed) % 3 {
                    0 => json!("0x2"),
                    1 => json!([1]),
                    _ => json!("2.9"),
                };
                Json(json!({"failed": failed}))
            },
        ))
        .with_state(calls.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let module = std::env::var_os("MOLECULE_TEST_AXIOM_JS_MODULE").unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/rejected-count-reference.mjs");
    let published = tokio::task::spawn_blocking({
        let endpoint = endpoint.clone();
        move || {
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .arg(fixture)
                .arg(module)
                .arg(endpoint)
                .output()
                .unwrap()
        }
    })
    .await
    .unwrap();
    assert!(
        published.status.success(),
        "published Axiom acknowledgment fixture failed"
    );
    let expected: Value = serde_json::from_slice(&published.stdout).unwrap();
    assert_eq!(
        expected,
        json!([
            {"queued": 3, "sent": 1, "dropped": 2, "pending": 0},
            {"queued": 6, "sent": 3, "dropped": 3, "pending": 0},
            {"queued": 9, "sent": 4, "dropped": 5, "pending": 0},
        ])
    );

    let (provider, worker) = Axiom::start(Options {
        token: "rust-fixture-token".into(),
        dataset: "rust-acknowledgments".into(),
        edge_endpoint: Some(endpoint),
        flush_interval: Duration::from_secs(60),
        batch_size: NonZeroUsize::new(4).unwrap(),
        ..Options::default()
    })
    .unwrap();
    let provider = Arc::new(provider);
    let logger = AxiomLogger::new(
        provider.clone(),
        LoggerOptions {
            inner: None,
            ..LoggerOptions::default()
        },
    );
    let mut reports = Vec::new();
    for _ in 0..3 {
        for _ in 0..3 {
            logger.emit(Entry {
                level: Level::Info,
                message: "rust-fixture-log",
                fields: &Properties::new(),
            });
        }
        assert!(matches!(
            logger.flush().await,
            Err(AnalyticsError::Transport(HttpError::InvalidResponse))
        ));
        let stats = provider.stats();
        reports.push(json!({"queued": stats.queued, "sent": stats.sent, "dropped": stats.dropped, "pending": stats.pending}));
    }
    assert_eq!(json!(reports), expected);
    assert_eq!(calls.load(Ordering::Relaxed), 6);
    logger.shutdown(Duration::from_secs(3)).await.unwrap();
    worker.unwrap().await.unwrap().unwrap();
    server.abort();
}

impl Logger for LocalLogs {
    fn emit(&self, entry: Entry<'_>) {
        self.0
            .lock()
            .unwrap()
            .push((entry.level, entry.message.to_owned()));
    }
}

#[test]
fn axiom_logger_splits_words_fields_errors_and_extra_values() {
    let failure = Properties::from_iter([("name".to_owned(), "FixtureError".into())]);
    let (message, fields) = split_log_args([
        LogArgument::Value(&json!("Rust fixture")),
        LogArgument::Value(&json!(2)),
        LogArgument::Value(&json!(true)),
        LogArgument::Value(&json!({"scope":"old","attempt":1})),
        LogArgument::Value(&json!({"scope":"current"})),
        LogArgument::Value(&json!(["fixture", null])),
        LogArgument::Value(&json!(null)),
        LogArgument::Error {
            message: "rust-fixture-failure",
            fields: &failure,
        },
    ]);
    assert_eq!(message, "Rust fixture 2 true");
    assert_eq!(
        json!(fields),
        json!({
            "scope":"current", "attempt":1, "args":[["fixture",null],null],
            "error":{"name":"FixtureError","message":"rust-fixture-failure"}
        })
    );
    let (message, _) = split_log_args([LogArgument::Error {
        message: "rust-only-error",
        fields: &failure,
    }]);
    assert_eq!(message, "rust-only-error");
    let (message, fields) = split_log_args([
        LogArgument::Error {
            message: "rust-first-error",
            fields: &failure,
        },
        LogArgument::Error {
            message: "rust-second-error",
            fields: &failure,
        },
    ]);
    assert!(message.is_empty() && !fields.contains_key("error"));
    assert_eq!(fields["errors"][1]["message"], "rust-second-error");
}

#[tokio::test]
async fn axiom_logger_configuration_and_stamps_are_application_scoped() {
    struct Settings(Values);

    impl ConfigProvider for Settings {
        fn get(&self, key: &str) -> Option<SecretValue> {
            self.0.get(key).cloned()
        }

        fn get_all(&self) -> Values {
            self.0.clone()
        }
    }

    let (received, mut records) = mpsc::unbounded_channel();
    let app = Router::new().route(
        "/v1/ingest/rust-dataset",
        post(move |headers: HeaderMap, payload: String| {
            let received = received.clone();
            async move {
                assert!(headers[header::AUTHORIZATION] == "Bearer rust-fixture-token");
                assert!(headers["x-axiom-org-id"] == "rust-fixture-org");
                received.send(payload).unwrap();
                Json(json!({"ingested":1,"failed":0}))
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let configured = Registry::default();
    configured.bond(
        CONFIG,
        Arc::new(Settings(
            [
                ("AXIOM_TOKEN", "rust-fixture-token"),
                ("AXIOM_DATASET", "rust-dataset"),
                ("AXIOM_ORG_ID", "rust-fixture-org"),
                ("AXIOM_EDGE_URL", endpoint.as_str()),
                ("NODE_ENV", "rust-fixture-env"),
            ]
            .into_iter()
            .map(|(key, value)| (key.to_owned(), SecretValue::new(value)))
            .collect(),
        )),
    );
    let unconfigured = Registry::default();
    unconfigured.bond(CONFIG, Arc::new(Settings(Values::new())));
    let (disabled, task) = Axiom::start(Options::from_registry(&unconfigured)).unwrap();
    assert!(!disabled.is_enabled() && task.is_none());
    let (provider, worker) = Axiom::start(Options::from_registry(&configured)).unwrap();
    let logger = AxiomLogger::new(
        Arc::new(provider),
        LoggerOptions {
            inner: None,
            ..LoggerOptions::default()
        },
    );
    logger.emit(Entry {
        level: Level::Info,
        message: "rust-scoped-logger",
        fields: &Properties::new(),
    });
    logger.shutdown(Duration::from_secs(2)).await.unwrap();
    let record: Value = serde_json::from_str(records.try_recv().unwrap().trim()).unwrap();
    assert_eq!(record["env"], "rust-fixture-env");
    assert_eq!(record["message"], "rust-scoped-logger");
    worker.unwrap().await.unwrap().unwrap();
    server.abort();
}

#[tokio::test]
async fn axiom_batches_analytics_and_logs_retries_and_reports_partial_ingest() {
    let (observed, mut batches) = mpsc::unbounded_channel();
    let calls = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route("/v1/datasets/rust-dataset/ingest", post(ingest))
        .with_state(Fixture {
            observed,
            calls: calls.clone(),
        });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (provider, worker) = Axiom::start(Options {
        token: "rust-fixture-token".to_owned(),
        dataset: "rust-dataset".to_owned(),
        organization: Some("rust-organization".to_owned()),
        api_endpoint: endpoint,
        flush_interval: Duration::from_secs(60),
        batch_size: NonZeroUsize::new(8).unwrap(),
        stamp: [("service".to_owned(), json!("rust-fixture"))]
            .into_iter()
            .collect(),
        ..Options::default()
    })
    .unwrap();
    assert!(provider.is_enabled());
    assert_eq!(provider.dataset(), Some("rust-dataset"));
    assert_eq!(provider.stats(), IngestStats::default());
    let provider = Arc::new(provider);
    let local = Arc::new(LocalLogs::default());
    let logger = AxiomLogger::new(
        provider.clone(),
        LoggerOptions {
            inner: Some(local.clone()),
            ..LoggerOptions::default()
        },
    );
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
            name: "rust-signup".to_owned(),
            user_id: Some("rust-user".to_owned()),
            timestamp: Some("2026-03-20T15:45:00+02:00".to_owned()),
            ..Event::default()
        })
        .await
        .unwrap();
    provider
        .page(PageView {
            anonymous_id: Some("rust-visitor".to_owned()),
            path: Some("/rust-home".to_owned()),
            ..PageView::default()
        })
        .await
        .unwrap();
    provider.group("rust-group", None).await.unwrap();
    let fields = Properties::from_iter([("fixtureId".to_owned(), json!("rust-axiom-log"))]);
    for (level, message) in [(Level::Debug, "rust-local-only"), (Level::Warn, "rust-log")] {
        logger.emit(Entry {
            level,
            message,
            fields: &fields,
        });
    }
    let object_logger = AxiomLogger::new(
        provider.clone(),
        LoggerOptions {
            inner: None,
            fields_mode: LogFieldsMode::Object,
            ..LoggerOptions::default()
        },
    );
    object_logger.emit(Entry {
        level: Level::Info,
        message: "rust-log-object",
        fields: &fields,
    });
    assert_eq!(
        provider.stats(),
        IngestStats {
            queued: 6,
            pending: 6,
            ..IngestStats::default()
        }
    );
    logger.flush().await.unwrap();
    assert_eq!(
        provider.stats(),
        IngestStats {
            queued: 6,
            sent: 6,
            ..IngestStats::default()
        }
    );
    let docs = batches.try_recv().unwrap();
    assert_eq!(calls.load(Ordering::Relaxed), 2);
    assert_eq!(docs.len(), 6);
    assert!(docs.iter().all(|doc| doc["service"] == "rust-fixture"));
    assert_eq!(docs[0]["event"], "user.identified");
    assert_eq!(docs[0]["properties"], json!({"name":"Fixture"}));
    assert_eq!(docs[1]["_time"], "2026-03-20T13:45:00.000Z");
    assert_eq!(docs[1]["kind"], "track");
    assert_eq!(docs[2]["anonymousId"], "rust-visitor");
    assert_eq!(docs[2]["properties"], json!({"path":"/rust-home"}));
    assert_eq!(docs[3]["groupId"], "rust-group");
    assert_eq!(docs[4]["message"], "rust-log");
    assert_eq!(docs[4]["level"], "warn");
    assert_eq!(docs[4]["kind"], "log");
    assert_eq!(
        serde_json::from_str::<Value>(docs[4]["fields"].as_str().unwrap()).unwrap(),
        json!(fields)
    );
    assert_eq!(docs[5]["message"], "rust-log-object");
    assert_eq!(docs[5]["fields"], json!(fields));
    assert_eq!(
        local.0.lock().unwrap().as_slice(),
        &[
            (Level::Debug, "rust-local-only".into()),
            (Level::Warn, "rust-log".into())
        ]
    );

    provider
        .track(Event {
            name: "rust-partial".to_owned(),
            ..Event::default()
        })
        .await
        .unwrap();
    assert_eq!(
        provider.flush().await,
        Err(AnalyticsError::Transport(HttpError::InvalidResponse))
    );
    assert_eq!(batches.try_recv().unwrap().len(), 1);
    assert_eq!(
        provider.stats(),
        IngestStats {
            queued: 7,
            sent: 6,
            dropped: 1,
            pending: 0,
        }
    );
    provider
        .track(Event {
            name: "rust-drain".to_owned(),
            ..Event::default()
        })
        .await
        .unwrap();
    drop(logger);
    drop(object_logger);
    drop(provider);
    worker.unwrap().await.unwrap().unwrap();
    assert_eq!(batches.try_recv().unwrap()[0]["event"], "rust-drain");
    assert!(batches.try_recv().is_err());
    server.abort();
}

#[tokio::test]
async fn axiom_logger_shutdown_drains_once_and_keeps_the_inner_logger_open() {
    let (received, mut reports) = mpsc::unbounded_channel();
    let app = Router::new().route(
        "/v1/datasets/rust-dataset/ingest",
        post(move |payload: String| {
            let received = received.clone();
            async move {
                received.send(payload).unwrap();
                Json(json!({"ingested":1,"failed":0}))
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (provider, worker) = Axiom::start(Options {
        token: "rust-fixture-token".into(),
        dataset: "rust-dataset".into(),
        api_endpoint: endpoint,
        flush_interval: Duration::from_secs(60),
        ..Options::default()
    })
    .unwrap();
    let inner = Arc::new(LocalLogs::default());
    let logger = AxiomLogger::new(
        Arc::new(provider),
        LoggerOptions {
            inner: Some(inner.clone()),
            ..LoggerOptions::default()
        },
    );
    let fields = Properties::new();
    let emit = |message| {
        logger.emit(Entry {
            level: Level::Info,
            message,
            fields: &fields,
        })
    };
    emit("rust-drained-log");
    logger.shutdown(Duration::from_secs(2)).await.unwrap();
    let drained: Value = serde_json::from_str(reports.try_recv().unwrap().trim()).unwrap();
    assert_eq!(drained["message"], "rust-drained-log");
    worker.unwrap().await.unwrap().unwrap();
    emit("rust-local-after-shutdown");
    logger.shutdown(Duration::from_secs(2)).await.unwrap();
    assert!(reports.try_recv().is_err());
    assert_eq!(inner.0.lock().unwrap().len(), 2);
    server.abort();
}

#[tokio::test]
async fn axiom_logger_preserves_oldest_lines_when_the_remote_byte_budget_fills() {
    let (received, mut batches) = mpsc::unbounded_channel();
    let app = Router::new().route(
        "/v1/datasets/rust-dataset/ingest",
        post(move |payload: String| {
            let received = received.clone();
            async move {
                assert!(payload.len() < 2_000);
                let values = payload
                    .lines()
                    .map(|line| serde_json::from_str::<Value>(line).unwrap())
                    .collect::<Vec<_>>();
                let count = values.len();
                received.send(values).unwrap();
                Json(json!({"ingested":count,"failed":0}))
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (provider, worker) = Axiom::start_with_byte_limits(
        Options {
            token: "rust-fixture-token".into(),
            dataset: "rust-dataset".into(),
            api_endpoint: endpoint,
            flush_interval: Duration::from_secs(60),
            ..Options::default()
        },
        ByteLimits {
            batch: NonZeroUsize::new(2_000).unwrap(),
            queued: NonZeroUsize::new(3_500).unwrap(),
        },
    )
    .unwrap();
    let inner = Arc::new(LocalLogs::default());
    let logger = AxiomLogger::new(
        Arc::new(provider),
        LoggerOptions {
            inner: Some(inner.clone()),
            ..LoggerOptions::default()
        },
    );
    let fields = Properties::from_iter([("fixture".to_owned(), "x".repeat(1400).into())]);
    let emit = |message| {
        logger.emit(Entry {
            level: Level::Info,
            message,
            fields: &fields,
        })
    };
    for message in ["rust-first", "rust-second", "rust-third", "rust-fourth"] {
        emit(message);
    }
    logger.flush().await.unwrap();
    for expected in ["rust-first", "rust-second"] {
        let records = batches.try_recv().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["message"], expected);
    }
    assert!(batches.try_recv().is_err());
    assert_eq!(inner.0.lock().unwrap().len(), 4);
    emit("rust-after-drain");
    logger.shutdown(Duration::from_secs(2)).await.unwrap();
    assert_eq!(
        batches.try_recv().unwrap()[0]["message"],
        "rust-after-drain"
    );
    worker.unwrap().await.unwrap().unwrap();
    server.abort();
}

#[tokio::test]
async fn axiom_logger_shutdown_deadline_aborts_the_live_transport_worker() {
    let seen = Arc::new(tokio::sync::Notify::new());
    let app = Router::new().route(
        "/v1/datasets/rust-dataset/ingest",
        post({
            let seen = seen.clone();
            move || {
                let seen = seen.clone();
                async move {
                    seen.notify_one();
                    std::future::pending::<StatusCode>().await
                }
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (provider, worker) = Axiom::start(Options {
        token: "rust-fixture-token".into(),
        dataset: "rust-dataset".into(),
        api_endpoint: endpoint,
        batch_size: NonZeroUsize::new(1).unwrap(),
        timeout: Duration::from_secs(10),
        ..Options::default()
    })
    .unwrap();
    let provider = Arc::new(provider);
    let logger = AxiomLogger::new(
        provider.clone(),
        LoggerOptions {
            inner: None,
            ..LoggerOptions::default()
        },
    );
    logger.emit(Entry {
        level: Level::Error,
        message: "rust-log-in-flight",
        fields: &Properties::new(),
    });
    tokio::time::timeout(Duration::from_secs(2), seen.notified())
        .await
        .unwrap();
    assert_eq!(
        logger.shutdown(Duration::from_millis(30)).await,
        Err(AnalyticsError::Transport(HttpError::TimedOut))
    );
    assert!(worker.unwrap().await.unwrap_err().is_cancelled());
    provider.group("rust-after-shutdown", None).await.unwrap();
    assert_eq!(
        provider.stats(),
        IngestStats {
            queued: 1,
            dropped: 2,
            ..IngestStats::default()
        }
    );
    server.abort();
}

async fn ingest(
    State(state): State<Fixture>,
    headers: HeaderMap,
    payload: String,
) -> (StatusCode, Json<Value>) {
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-fixture-token");
    assert_eq!(headers["x-axiom-org-id"], "rust-organization");
    assert_eq!(headers[header::CONTENT_TYPE], "application/x-ndjson");
    if state.calls.fetch_add(1, Ordering::Relaxed) == 0 {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})));
    }
    let docs = payload
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>();
    let failures = docs
        .iter()
        .filter(|doc| doc["event"] == "rust-partial")
        .count();
    let count = docs.len();
    state.observed.send(docs).unwrap();
    (
        StatusCode::OK,
        Json(json!({"ingested":count-failures,"failed":failures})),
    )
}

#[tokio::test]
async fn axiom_without_credentials_does_not_create_a_worker() {
    let (provider, worker) = Axiom::start(Options::default()).unwrap();
    assert!(!provider.is_enabled());
    assert_eq!(provider.dataset(), None);
    assert!(worker.is_none());
    provider
        .track(Event {
            name: "rust-disabled".to_owned(),
            ..Event::default()
        })
        .await
        .unwrap();
    provider.flush().await.unwrap();
    assert_eq!(provider.stats(), IngestStats::default());
}

#[tokio::test]
#[ignore = "requires configured Axiom sandbox credentials and writes one rust-* event"]
async fn axiom_live_rust_sandbox_event() {
    let (provider, worker) = Axiom::start(Options::from_env()).unwrap();
    assert!(
        provider.is_enabled(),
        "Axiom sandbox credentials are missing"
    );
    provider
        .track(Event {
            name: "rust-runtime-conformance".to_owned(),
            anonymous_id: Some(format!("rust-{}", Uuid::new_v4())),
            ..Event::default()
        })
        .await
        .unwrap();
    provider.flush().await.unwrap();
    assert_eq!(
        provider.stats(),
        IngestStats {
            queued: 1,
            sent: 1,
            ..IngestStats::default()
        }
    );
    drop(provider);
    worker.unwrap().await.unwrap().unwrap();
}

#[tokio::test]
#[ignore = "requires configured Axiom sandbox credentials and writes one rust-* log"]
async fn axiom_log_live_rust_sandbox_record() {
    let (provider, worker) = Axiom::start(Options::from_env()).unwrap();
    let logger = AxiomLogger::new(
        Arc::new(provider),
        LoggerOptions {
            inner: None,
            ..LoggerOptions::default()
        },
    );
    assert!(logger.is_enabled(), "Axiom sandbox credentials are missing");
    let fields = Properties::from_iter([(
        "fixtureId".to_owned(),
        json!(format!("rust-log-{}", Uuid::new_v4())),
    )]);
    logger.emit(Entry {
        level: Level::Info,
        message: "rust-axiom-logger-conformance",
        fields: &fields,
    });
    logger.shutdown(Duration::from_secs(5)).await.unwrap();
    worker.unwrap().await.unwrap().unwrap();
}
