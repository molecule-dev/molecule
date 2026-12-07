use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{Router, body::Bytes, extract::State, routing::post};
use http::{HeaderMap, StatusCode};
use molecule_api::bond::Registry;
use molecule_api::error_tracking::{
    Context, ERROR_TRACKING, ErrorTrackingProvider, Header, RequestContext, Severity,
    TrackingError, User, capture_exception, capture_message, flush, set_user,
};
use molecule_api::logger::{Entry, LOGGER, Level, Logger};
use molecule_api::secrets::SecretValue;
use molecule_api_error_tracking::{ConsoleTracker, Sentry, SentryConfig};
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
