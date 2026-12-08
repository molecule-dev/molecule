use std::num::NonZeroUsize;
use std::sync::Arc;

use async_trait::async_trait;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use axum::{Router, middleware, routing::get};
use molecule_api::analytics::{ANALYTICS, Analytics, AnalyticsError, Event, PageView, User};
use molecule_api::bond::Registry;
use molecule_api::http::HttpError;
use molecule_api::logger::{Level, Log};
use molecule_api::middleware::analytics::{RequestAnalytics, track_request};
use tokio::sync::mpsc;
use tower::ServiceExt;

struct Capture(mpsc::UnboundedSender<Option<Event>>);

#[async_trait]
impl Analytics for Capture {
    async fn identify(&self, _: User) -> Result<(), AnalyticsError> {
        Ok(())
    }
    async fn page(&self, _: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.0.send(Some(event)).unwrap();
        Err(AnalyticsError::Transport(HttpError::Unavailable))
    }

    async fn flush(&self) -> Result<(), AnalyticsError> {
        self.0.send(None).unwrap();
        Ok(())
    }
}

#[tokio::test]
async fn request_analytics_is_bounded_safe_and_independent_of_response() {
    let registry = Arc::new(Registry::default());
    let log = Arc::new(Log::new(registry.clone(), Level::Silent));
    let capacity = NonZeroUsize::new(2).unwrap();
    assert!(RequestAnalytics::start(&registry, log.clone(), capacity).is_err());
    let (observed, mut events) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(Capture(observed)) as Arc<dyn Analytics>);
    let (settings, worker) = RequestAnalytics::start(&registry, log, capacity).unwrap();
    let app = Router::new()
        .route("/health", get(|| async { StatusCode::NO_CONTENT }))
        .route(
            "/items/{id}",
            get(|| async { (StatusCode::ACCEPTED, "rust-body") }),
        )
        .layer(middleware::from_fn_with_state(
            Arc::new(settings),
            track_request,
        ));
    let send = |uri| {
        app.clone()
            .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
    };
    let health = send("/health").await.unwrap();
    assert_eq!(health.status(), StatusCode::NO_CONTENT);
    let aborted = send("/items/rust-abandoned").await.unwrap();
    drop(aborted);
    let response = send("/items/rust-private?token=rust-private")
        .await
        .unwrap();
    assert!(events.try_recv().is_err());
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    assert_eq!(
        to_bytes(response.into_body(), 100).await.unwrap(),
        "rust-body"
    );
    drop(app);
    worker.await.unwrap();

    let event = events.try_recv().unwrap().unwrap();
    assert_eq!(event.name, "api.request");
    assert!(event.user_id.is_none());
    let properties = event.properties.unwrap();
    assert_eq!(properties["path"], "/items/{id}");
    assert_eq!(properties["status"], 202);
    assert_eq!(properties["method"], "GET");
    assert!(properties["duration_ms"].as_u64().is_some());
    assert!(events.try_recv().unwrap().is_none());
    assert!(events.try_recv().is_err());
}

#[tokio::test]
async fn request_analytics_bond_is_optional_and_replacement_affects_future_completions() {
    let registry = Arc::new(Registry::default());
    let log = Arc::new(Log::new(registry.clone(), Level::Silent));
    let capacity = NonZeroUsize::new(4).unwrap();
    let (mut settings, worker) = RequestAnalytics::from_registry(registry.clone(), log, capacity);
    settings.exclude_paths.insert("/skip".into());
    let app = Router::new()
        .route("/{path}", get(|| async { StatusCode::NO_CONTENT }))
        .layer(middleware::from_fn_with_state(
            Arc::new(settings),
            track_request,
        ));
    let send = |path| {
        app.clone()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
    };
    assert_eq!(
        send("/without-provider").await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    let (first, mut first_events) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(Capture(first)) as Arc<dyn Analytics>);
    assert_eq!(
        send("/skip").await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        send("/first").await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    let (second, mut second_events) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(Capture(second)) as Arc<dyn Analytics>);
    assert_eq!(
        send("/second").await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    drop(app);
    worker.await.unwrap();

    for events in [&mut first_events, &mut second_events] {
        let event = events.try_recv().unwrap().unwrap();
        assert_eq!(event.name, "api.request");
        assert_eq!(event.properties.unwrap()["path"], "/{path}");
        assert!(events.try_recv().unwrap().is_none());
        assert!(events.try_recv().is_err());
    }
}
