use std::sync::{Arc, Mutex};

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use axum::{Extension, Router, middleware, routing::get};
use molecule_api::bond::Registry;
use molecule_api::logger::{Entry, LOGGER, Level, Log, Logger};
use molecule_api::middleware::request_logging::{RequestLogging, log_request};
use serde_json::{Map, Value, json};
use tower::ServiceExt;

#[derive(Default)]
struct Capture(Mutex<Vec<CapturedEntry>>);

type CapturedEntry = (Level, String, Map<String, Value>);

impl Logger for Capture {
    fn emit(&self, entry: Entry<'_>) {
        self.0
            .lock()
            .unwrap()
            .push((entry.level, entry.message.to_owned(), entry.fields.clone()));
    }
}

#[test]
fn logger_filters_levels_and_uses_the_current_bond() {
    let registry = Arc::new(Registry::default());
    let first = Arc::new(Capture::default());
    let second = Arc::new(Capture::default());
    registry.bond(LOGGER, first.clone() as Arc<dyn Logger>);
    let log = Log::new(registry.clone(), Level::Info);
    let fields = Map::new();
    let send = |level| {
        log.emit(Entry {
            level,
            message: "rust-fixture",
            fields: &fields,
        })
    };
    send(Level::Debug);
    send(Level::Warn);
    assert_eq!(first.0.lock().unwrap().len(), 1);
    registry.bond(LOGGER, second.clone() as Arc<dyn Logger>);
    log.set_level("dEbUg".parse().unwrap());
    send(Level::Debug);
    log.set_level(Level::Silent);
    send(Level::Error);
    send(Level::Silent);
    assert_eq!(
        *second.0.lock().unwrap(),
        [(Level::Debug, "rust-fixture".to_owned(), fields)]
    );
    assert_eq!(log.level(), Level::Silent);
    assert!("unrecognized".parse::<Level>().is_err());
}

#[tokio::test]
async fn request_logging_preserves_response_and_records_safe_completion() {
    let registry = Arc::new(Registry::default());
    let capture = Arc::new(Capture::default());
    registry.bond(LOGGER, capture.clone() as Arc<dyn Logger>);
    let mut settings = RequestLogging::new(Arc::new(Log::new(registry, Level::Trace)));
    settings
        .base_fields
        .insert("service".to_owned(), "rust-fixture".into());
    let app = Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/health/detail", get(|| async { StatusCode::NO_CONTENT }))
        .route(
            "/items/{id}",
            get(|| async { (StatusCode::BAD_REQUEST, "input error") }),
        )
        .route(
            "/failure",
            get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
        )
        .layer(middleware::from_fn_with_state(
            Arc::new(settings),
            log_request,
        ));

    let send = |path| {
        app.clone().oneshot(
            Request::builder()
                .uri(path)
                .header("authorization", "rust-fixture-private-header")
                .body(Body::empty())
                .unwrap(),
        )
    };
    let reply = send("/items/rust-fixture-private-segment?token=rust-fixture-private-query")
        .await
        .unwrap();
    assert!(capture.0.lock().unwrap().is_empty());
    assert_eq!(reply.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        to_bytes(reply.into_body(), 100).await.unwrap(),
        "input error"
    );
    let skipped = send("/health?probe=live").await.unwrap();
    assert_eq!(to_bytes(skipped.into_body(), 100).await.unwrap(), "ok");
    let aborted = send("/items/rust-abandoned").await.unwrap();
    drop(aborted);
    assert_eq!(capture.0.lock().unwrap().len(), 1);
    assert_eq!(
        send("/health/detail").await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        send("/failure").await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );

    let records = capture.0.lock().unwrap();
    assert_eq!(records.len(), 3);
    assert_eq!(records[0].0, Level::Warn);
    assert_eq!(records[0].1, "http.request");
    assert_eq!(records[0].2["event"], json!("http.request"));
    assert_eq!(records[0].2["method"], json!("GET"));
    assert_eq!(records[0].2["path"], json!("/items/{id}"));
    assert_eq!(records[0].2["status"], json!(400));
    assert_eq!(records[0].2["service"], json!("rust-fixture"));
    assert!(records[0].2["duration_ms"].as_u64().is_some());
    assert_eq!(records[1].0, Level::Info);
    assert_eq!(records[2].0, Level::Error);
    assert!(records.iter().all(|(_, _, fields)| {
        !serde_json::to_string(fields)
            .unwrap()
            .contains("rust-fixture-private")
    }));
}

#[tokio::test]
async fn request_logging_resolves_typed_completion_fields_and_retains_the_base_record() {
    #[derive(Clone)]
    struct RequestId(&'static str);
    #[derive(Clone)]
    struct ResponseTag(&'static str);

    let registry = Arc::new(Registry::default());
    let capture = Arc::new(Capture::default());
    registry.bond(LOGGER, capture.clone() as Arc<dyn Logger>);
    let mut settings = RequestLogging::new(Arc::new(Log::new(registry, Level::Trace)));
    settings
        .base_fields
        .insert("component".into(), "api".into());
    settings.resolve_fields = Some(Arc::new(|context| {
        let request_id = context.request_extensions.get::<RequestId>()?;
        let outcome = context.response_extensions.get::<ResponseTag>()?;
        assert_eq!(context.method, axum::http::Method::GET);
        assert_eq!(context.path, "/resolved");
        assert_eq!(context.status, StatusCode::ACCEPTED);
        Some(Map::from_iter([
            ("request_id".into(), request_id.0.into()),
            ("component".into(), outcome.0.into()),
        ]))
    }));
    let app = Router::new()
        .route(
            "/resolved",
            get(|| async {
                (
                    StatusCode::ACCEPTED,
                    Extension(ResponseTag("handler")),
                    "accepted",
                )
            }),
        )
        .route("/base", get(|| async { StatusCode::NO_CONTENT }))
        .layer(middleware::from_fn_with_state(
            Arc::new(settings),
            log_request,
        ));

    let request = Request::get("/resolved")
        .extension(RequestId("rust-log-request"))
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert!(capture.0.lock().unwrap().is_empty());
    assert_eq!(
        to_bytes(response.into_body(), 128).await.unwrap(),
        "accepted"
    );
    let response = app
        .oneshot(Request::get("/base").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);

    let records = capture.0.lock().unwrap();
    assert_eq!(records.len(), 2);
    assert_eq!(records[0].2["request_id"], "rust-log-request");
    assert_eq!(records[0].2["component"], "handler");
    assert_eq!(records[1].2["component"], "api");
    assert_eq!(records[1].2["status"], 204);
    assert!(!records[1].2.contains_key("request_id"));
}
