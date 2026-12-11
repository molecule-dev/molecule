use std::{
    path::Path,
    process::Command,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Router,
    body::Bytes,
    extract::State,
    response::{IntoResponse, Response},
    routing::post,
};
use http::{HeaderMap, StatusCode};
use molecule_api::bond::Registry;
use molecule_api::error_tracking::{
    Context, ERROR_TRACKING, ErrorTrackingProvider, Header, RequestContext, Severity, Tag,
    TrackingError, User, capture_exception, capture_message, flush, set_user,
};
use molecule_api::http::HttpError;
use molecule_api::logger::{Entry, LOGGER, Level, Logger};
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api_config_env::Env;
use molecule_api_error_tracking::{ConsoleTracker, Sentry, SentryConfig, parse_traces_sample_rate};
use serde_json::{Map, Value, json};

type LogEvent = (Level, String, Map<String, Value>);

#[derive(Default)]
struct Log(Mutex<Vec<LogEvent>>);

impl Logger for Log {
    fn emit(&self, entry: Entry<'_>) {
        self.0.lock().expect("fixture log").push((
            entry.level,
            entry.message.to_owned(),
            entry.fields.clone(),
        ));
    }
}

struct Unavailable;

#[async_trait::async_trait]
impl ErrorTrackingProvider for Unavailable {
    fn capture_exception(
        &self,
        _: &Value,
        _: Option<&Context>,
    ) -> Result<Option<String>, TrackingError> {
        Err(TrackingError::Unavailable)
    }
    fn capture_message(
        &self,
        _: &str,
        _: Severity,
        _: Option<&Context>,
    ) -> Result<Option<String>, TrackingError> {
        Err(TrackingError::Unavailable)
    }
    fn set_user(&self, _: Option<User>) -> Result<(), TrackingError> {
        Err(TrackingError::Unavailable)
    }
    async fn flush(&self, _: Option<Duration>) -> Result<bool, TrackingError> {
        Err(TrackingError::Unavailable)
    }
}

fn context() -> Context {
    Context {
        request: Some(RequestContext {
            method: Some("GET".to_owned()),
            url: Some("https://account:fixture@site.example/items?sort=desc&%74oken=ignore-me&view=compact#fixture".to_owned()),
            headers: Some([("Authorization".to_owned(), Header::Single("fixture-private-header".to_owned())), ("x-request-id".to_owned(),Header::Single("rust-req-1".to_owned()))].into()),
            query: Some(json!({"sort":"desc","access_token":"fixture-private-query"}).as_object().expect("query").clone()),
        }),
        extra: Some(json!({"object":[{"sessionId":"fixture-private-session","entry":"rust-event"}]}).as_object().expect("extra").clone()),
        ..Context::default()
    }
}

#[tokio::test]
async fn optional_tracking_preserves_app_flow_and_console_maps_severity_scope_and_fields() {
    let registry = Registry::default();
    let log = Arc::new(Log::default());
    registry.bond(LOGGER, log.clone());
    assert_eq!(capture_exception(&registry, &json!("unbonded"), None), None);
    assert_eq!(
        capture_message(&registry, "unbonded", Severity::Info, None),
        None
    );
    set_user(&registry, Some(User::default()));
    assert!(flush(&registry, None).await);
    assert!(log.0.lock().expect("fixture log").is_empty());

    registry.bond(ERROR_TRACKING, Arc::new(Unavailable));
    assert_eq!(
        capture_exception(&registry, &json!("unavailable"), None),
        None
    );
    assert_eq!(
        capture_message(&registry, "unavailable", Severity::Info, None),
        None
    );
    set_user(&registry, None);
    assert!(!flush(&registry, Some(Duration::from_millis(250))).await);
    {
        let logs = log.0.lock().expect("four warnings");
        assert_eq!(logs.len(), 4);
        assert!(
            logs.iter()
                .all(|(level, _, fields)| *level == Level::Warn && fields.is_empty())
        );
    }
    registry.bond(ERROR_TRACKING, Arc::new(ConsoleTracker::new(log.clone())));
    set_user(
        &registry,
        Some(User {
            id: Some("rust-scoped".to_owned()),
            ..User::default()
        }),
    );
    let exception = capture_exception(
        &registry,
        &json!({"message":"rust-broken","password":"fixture-private-error"}),
        Some(&context()),
    )
    .expect("exception event id");
    let mut context = context();
    context.user = Some(User {
        id: Some("rust-override".to_owned()),
        ..User::default()
    });
    let message = capture_message(&registry, "rust-queue", Severity::Warning, Some(&context))
        .expect("message event id");
    set_user(&registry, None);
    for level in [
        Severity::Fatal,
        Severity::Error,
        Severity::Info,
        Severity::Debug,
    ] {
        assert!(capture_message(&registry, "rust-message", level, None).is_some());
    }
    assert!(flush(&registry, None).await);
    assert_ne!(exception, message);
    let logs = log.0.lock().expect("captured log");
    assert_eq!(logs.len(), 10);
    let (level, line, fields) = &logs[4];
    assert_eq!(*level, Level::Error);
    assert_eq!(line, "error-tracking: exception captured");
    assert_eq!(fields["eventId"], exception);
    assert_eq!(fields["user"]["id"], "rust-scoped");
    assert_eq!(fields["error"], json!({"message":"rust-broken"}));
    assert_eq!(
        fields["request"]["url"],
        "https://site.example/items?sort=desc&view=compact"
    );
    assert_eq!(
        fields["request"]["headers"],
        json!({"x-request-id":"rust-req-1"})
    );
    assert_eq!(fields["request"]["query"], json!({"sort":"desc"}));
    assert_eq!(fields["extra"], json!({"object":[{"entry":"rust-event"}]}));
    assert_eq!(logs[5].0, Level::Warn);
    assert_eq!(logs[5].2["user"]["id"], "rust-override");
    assert_eq!(logs[5].2["eventId"], message);
    assert_eq!(
        [logs[6].0, logs[7].0, logs[8].0, logs[9].0],
        [Level::Error, Level::Error, Level::Info, Level::Debug]
    );
    assert!(
        logs[6..]
            .iter()
            .all(|(_, _, fields)| !fields.contains_key("user"))
    );
}

async fn envelope(
    State(records): State<Arc<Mutex<Vec<Value>>>>,
    headers: HeaderMap,
    bytes: Bytes,
) -> StatusCode {
    assert_eq!(headers["content-type"], "application/x-sentry-envelope");
    assert_eq!(
        headers["x-sentry-auth"],
        "Sentry sentry_version=7, sentry_key=fixturepublic, sentry_client=molecule-rust/0.1.0"
    );
    assert!(!headers.contains_key("authorization"));
    let mut parts = bytes.splitn(3, |byte| *byte == b'\n');
    let header: Value =
        serde_json::from_slice(parts.next().expect("envelope header")).expect("header JSON");
    let item: Value =
        serde_json::from_slice(parts.next().expect("item header")).expect("item JSON");
    let payload = parts.next().expect("event payload");
    assert_eq!(item["type"], "event");
    assert_eq!(item["length"].as_u64(), Some(payload.len() as u64));
    let event: Value = serde_json::from_slice(payload).expect("event JSON");
    assert_eq!(event["event_id"], header["event_id"]);
    assert_eq!(event["environment"], "rust-sandbox");
    assert_eq!(event["platform"], "rust");
    let should_fail = event["message"] == "rust-failed-delivery";
    if event["message"] == "rust-timed-out-flush" {
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    records.lock().expect("recorded envelope").push(event);
    if should_fail {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::ACCEPTED
    }
}

#[tokio::test]
async fn sentry_envelope_contract_covers_authentication_scope_and_flush_deadlines() {
    let absent = Sentry::new(None, SentryConfig::default()).expect("disabled Sentry");
    assert_eq!(
        absent
            .capture_message("rust-noop", Severity::Info, None)
            .expect("disabled capture"),
        None
    );
    assert!(absent.flush(None).await.expect("disabled flush"));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listen");
    let address = listener.local_addr().expect("local address");
    let fixture = Arc::new(Mutex::new(Vec::new()));
    let routes = Router::new()
        .route("/broker/api/123/envelope/", post(envelope))
        .with_state(fixture.clone());
    let server = tokio::spawn(async move { axum::serve(listener, routes).await.expect("serve") });
    let dsn = SecretValue::new(format!("http://fixturepublic@{address}/broker/123/"));
    let sentry = Sentry::new(
        Some(&dsn),
        SentryConfig {
            environment: Some("rust-sandbox".to_owned()),
            ..SentryConfig::default()
        },
    )
    .expect("initialized provider");
    sentry
        .set_user(Some(User {
            id: Some("rust-scoped".to_owned()),
            ip_address: Some("192.0.2.1".to_owned()),
            ..User::default()
        }))
        .expect("scoped user");
    let id = sentry
        .capture_exception(
            &json!({"name":"TestError","message":"rust-exception"}),
            Some(&context()),
        )
        .expect("queued exception")
        .expect("event id");
    assert_eq!(id.len(), 32);
    sentry.set_user(None).expect("cleared user");
    assert!(
        sentry
            .capture_message("rust-failed-delivery", Severity::Fatal, None)
            .expect("queued message")
            .is_some()
    );
    assert!(
        !sentry
            .flush(None)
            .await
            .expect("receipt for failed delivery")
    );
    assert!(
        sentry
            .capture_message("rust-timed-out-flush", Severity::Debug, None)
            .expect("queued message")
            .is_some()
    );
    assert!(
        !sentry
            .flush(Some(Duration::from_millis(1)))
            .await
            .expect("timed out")
    );
    assert!(sentry.flush(None).await.expect("flushed after delay"));
    let events = fixture.lock().expect("captured events");
    assert_eq!(events.len(), 3);
    assert_eq!(events[0]["event_id"], id);
    assert_eq!(
        events[0]["exception"]["values"][0],
        json!({"type":"TestError","value":"rust-exception"})
    );
    assert_eq!(events[0]["user"]["id"], "rust-scoped");
    assert_eq!(events[0]["user"]["ip_address"], "192.0.2.1");
    assert_eq!(
        events[0]["extra"]["request"]["headers"],
        json!({"x-request-id":"rust-req-1"})
    );
    assert_eq!(events[1]["level"], "fatal");
    assert!(events[1].get("user").is_none());
    assert_eq!(events[2]["level"], "debug");
    server.abort();
}

#[tokio::test]
async fn sentry_config_secrets_traces_sample_rate_and_rate_limits() {
    let definitions = Definitions::default();
    Sentry::register_secrets(&definitions);
    let dsn_def = definitions.get("SENTRY_DSN").unwrap();
    assert!(dsn_def.required);
    assert_eq!(
        dsn_def.help_url.as_deref(),
        Some("https://sentry.io/settings/projects/")
    );
    assert!(dsn_def.description.contains("Sentry DSN —"));
    let env_def = definitions.get("SENTRY_ENVIRONMENT").unwrap();
    assert!(!env_def.required);
    assert_eq!(env_def.example.as_deref(), Some("production"));
    let rate_def = definitions.get("SENTRY_TRACES_SAMPLE_RATE").unwrap();
    assert!(!rate_def.required);
    assert_eq!(rate_def.example.as_deref(), Some("0.1"));

    // Invalid DSN shapes are refused cleanly.
    for bad_dsn in [
        "http://public@o0.ingest.sentry.io/123",
        "https://public@o0.ingest.sentry.io/not-numeric",
        "https://o0.ingest.sentry.io/123",
        "https://public@o0.ingest.sentry.io/123?query=1",
        "not-a-url",
    ] {
        let secret = SecretValue::new(bad_dsn);
        assert_eq!(
            Sentry::new(Some(&secret), SentryConfig::default()).err(),
            Some(HttpError::InvalidConfiguration)
        );
    }

    let records = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .route("/broker/api/123/envelope/", post(capture_fixture_envelope))
        .with_state(records.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dsn = SecretValue::new(format!(
        "http://fixturepublic@{}/broker/123",
        listener.local_addr().unwrap()
    ));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    // Empty SENTRY_ENVIRONMENT falls back to NODE_ENV; valid SENTRY_TRACES_SAMPLE_RATE is preserved.
    let log = Log::default();
    let configured = Sentry::from_configuration_with_logger(
        &Env::from_values(
            [
                ("SENTRY_DSN".into(), dsn.clone()),
                ("SENTRY_ENVIRONMENT".into(), SecretValue::new("")),
                ("NODE_ENV".into(), SecretValue::new("staging")),
                ("SENTRY_TRACES_SAMPLE_RATE".into(), SecretValue::new("0.25")),
            ]
            .into(),
        )
        .unwrap(),
        &log,
    )
    .unwrap();
    assert!(configured.is_enabled());
    assert_eq!(configured.environment(), "staging");
    assert_eq!(configured.traces_sample_rate(), Some(0.25));
    assert!(log.0.lock().unwrap().is_empty());

    // Invalid SENTRY_TRACES_SAMPLE_RATE logs a warning and disables tracing instead of crashing.
    let invalid_rate = Sentry::from_configuration_with_logger(
        &Env::from_values(
            [
                ("SENTRY_DSN".into(), dsn.clone()),
                ("SENTRY_TRACES_SAMPLE_RATE".into(), SecretValue::new("lots")),
            ]
            .into(),
        )
        .unwrap(),
        &log,
    )
    .unwrap();
    assert_eq!(invalid_rate.traces_sample_rate(), None);
    assert_eq!(parse_traces_sample_rate(Some("1.5"), Some(&log)), None);
    assert_eq!(parse_traces_sample_rate(Some("-0.1"), None), None);
    assert_eq!(parse_traces_sample_rate(Some("0"), None), Some(0.0));
    assert_eq!(parse_traces_sample_rate(Some("1"), None), Some(1.0));
    {
        let logs = log.0.lock().unwrap();
        assert_eq!(logs.len(), 2);
        assert!(
            logs.iter().all(|(level, msg, _)| *level == Level::Warn
                && msg.contains("SENTRY_TRACES_SAMPLE_RATE"))
        );
    }

    // Per-event context overrides scoped user, tags + extra + request fold cleanly, and Sentry rate limits work.
    configured
        .set_user(Some(User {
            id: Some("scoped-user".into()),
            ..User::default()
        }))
        .unwrap();
    let override_ctx = Context {
        tags: Some([("source".into(), Tag::Text("worker".into()))].into()),
        user: Some(User {
            id: Some("override-user".into()),
            email: Some("override@example.test".into()),
            username: Some("alice".into()),
            ip_address: Some("203.0.113.7".into()),
        }),
        extra: json!({"orderId": "ord-1"}).as_object().cloned(),
        request: Some(RequestContext {
            method: Some("POST".into()),
            url: Some("https://api.example.test/orders".into()),
            ..RequestContext::default()
        }),
    };
    let event_id = configured
        .capture_exception(
            &json!({"name": "OrderError", "message": "boom"}),
            Some(&override_ctx),
        )
        .unwrap()
        .unwrap();
    assert_eq!(event_id.len(), 32);
    assert!(
        configured
            .flush(Some(Duration::from_secs(3)))
            .await
            .unwrap()
    );

    // Transaction rate limit does not block errors; error rate limit blocks subsequent error captures.
    for (message, delivered) in [
        ("rust-transaction-limit", true),
        ("rust-clear-retry", true),
        ("rust-error-limit", false),
        ("rust-throttled", false),
    ] {
        assert!(
            configured
                .capture_message(message, Severity::Warning, None)
                .unwrap()
                .is_some()
        );
        assert_eq!(
            configured
                .flush(Some(Duration::from_secs(3)))
                .await
                .unwrap(),
            delivered
        );
    }

    let events = records.lock().unwrap();
    assert_eq!(events.len(), 4);
    assert_eq!(events[0]["environment"], "staging");
    assert_eq!(events[0]["tags"]["source"], "worker");
    assert_eq!(events[0]["user"]["id"], "override-user");
    assert_eq!(events[0]["user"]["username"], "alice");
    assert_eq!(events[0]["user"]["ip_address"], "203.0.113.7");
    assert_eq!(events[0]["extra"]["orderId"], "ord-1");
    assert_eq!(events[0]["extra"]["request"]["method"], "POST");
    server.abort();
}

#[tokio::test]
#[ignore = "requires installing the exact published Sentry bond and SDK"]
async fn sentry_events_match_the_published_application_contract() {
    let module = std::env::var_os("MOLECULE_TEST_SENTRY_JS_MODULE")
        .expect("set MOLECULE_TEST_SENTRY_JS_MODULE to the published package entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/sentry-reference.mjs");
    let records = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .route("/broker/api/123/envelope/", post(capture_fixture_envelope))
        .with_state(records.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dsn = SecretValue::new(format!(
        "http://fixturepublic@{}/broker/123",
        listener.local_addr().unwrap()
    ));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let reference = tokio::task::spawn_blocking({
        let dsn = dsn.clone();
        move || {
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap_or_default())
                .env("MOLECULE_FIXTURE_DSN", dsn.expose())
                .arg(fixture)
                .arg(module)
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        reference.status.success(),
        "published Sentry fixture failed"
    );
    let reference: Value = serde_json::from_slice(&reference.stdout).unwrap();
    assert_eq!(
        reference,
        json!({"disabled": true, "flushed": true, "idLengths": [32, 32]})
    );
    let published = std::mem::take(&mut *records.lock().unwrap());
    let tracker = Sentry::from_configuration(
        &Env::from_values(
            [
                ("SENTRY_DSN".into(), dsn),
                ("SENTRY_ENVIRONMENT".into(), SecretValue::new("")),
            ]
            .into(),
        )
        .unwrap(),
    )
    .unwrap();
    tracker
        .set_user(Some(User {
            id: Some("rust-scope".into()),
            email: Some("rust-sentry@example.test".into()),
            ..User::default()
        }))
        .unwrap();
    let exception_context = Context {
        tags: Some([("fixture".into(), Tag::Flag(true))].into()),
        user: Some(User {
            id: Some("rust-override".into()),
            ..User::default()
        }),
        extra: json!({"fixture": "rust-extra"}).as_object().cloned(),
        request: Some(RequestContext {
            method: Some("GET".into()),
            url: Some("https://example.test/rust-events".into()),
            ..RequestContext::default()
        }),
    };
    assert_eq!(
        tracker
            .capture_exception(
                &json!({"name": "Error", "message": "rust-differential-exception"}),
                Some(&exception_context),
            )
            .unwrap()
            .unwrap()
            .len(),
        32
    );
    tracker.set_user(None).unwrap();
    assert_eq!(
        tracker
            .capture_message(
                "rust-differential-message",
                Severity::Warning,
                Some(&Context {
                    tags: Some([("fixture".into(), Tag::Number(7.into()))].into()),
                    ..Context::default()
                }),
            )
            .unwrap()
            .unwrap()
            .len(),
        32
    );
    assert!(tracker.flush(Some(Duration::from_secs(3))).await.unwrap());
    for (message, delivered) in [
        ("rust-transaction-limit", true),
        ("rust-clear-retry", true),
        ("rust-error-limit", false),
        ("rust-throttled", false),
    ] {
        assert!(
            tracker
                .capture_message(message, Severity::Info, None)
                .unwrap()
                .is_some()
        );
        assert_eq!(
            tracker.flush(Some(Duration::from_secs(3))).await.unwrap(),
            delivered
        );
    }
    let native = std::mem::take(&mut *records.lock().unwrap());
    assert_eq!(native.len(), 5);
    assert_eq!(fixture_events(native), fixture_events(published));
    server.abort();
}

async fn capture_fixture_envelope(
    State(records): State<Arc<Mutex<Vec<Value>>>>,
    bytes: Bytes,
) -> Response {
    let mut lines = bytes.splitn(3, |byte| *byte == b'\n');
    let header: Value = serde_json::from_slice(lines.next().unwrap()).unwrap();
    let item: Value = serde_json::from_slice(lines.next().unwrap()).unwrap();
    if item["type"] == "client_report" {
        return StatusCode::ACCEPTED.into_response();
    }
    let event: Value = serde_json::from_slice(lines.next().unwrap()).unwrap();
    assert_eq!(item["type"], "event");
    assert_eq!(header["event_id"], event["event_id"]);
    assert!(event["timestamp"].is_number());
    let response = match event["message"].as_str() {
        Some("rust-transaction-limit") => (
            StatusCode::ACCEPTED,
            [("x-sentry-rate-limits", "60:transaction:organization")],
        )
            .into_response(),
        Some("rust-clear-retry") => (StatusCode::ACCEPTED, [("retry-after", "0")]).into_response(),
        Some("rust-error-limit") => (
            StatusCode::TOO_MANY_REQUESTS,
            [("x-sentry-rate-limits", "60:error;transaction:organization")],
        )
            .into_response(),
        _ => StatusCode::ACCEPTED.into_response(),
    };
    records.lock().unwrap().push(event);
    response
}

fn fixture_events(events: Vec<Value>) -> Vec<Value> {
    let mut public: Vec<_> = events
        .iter()
        .map(|event| {
            let exception = &event["exception"]["values"][0];
            json!({
                "environment": event["environment"],
                "level": event["level"],
                "message": event["message"],
                "exceptionType": exception["type"],
                "exceptionValue": exception["value"],
                "tags": event["tags"],
                "userId": event["user"]["id"],
                "userEmail": event["user"]["email"],
                "fixture": event["extra"]["fixture"],
                "request": event["extra"]["request"],
            })
        })
        .collect();
    public.sort_by_key(|event| event["level"].to_string());
    public
}
