use axum::extract::State;
use axum::http::StatusCode;
use axum::{Json, Router, routing::post};
use molecule_api::analytics::{Analytics, AnalyticsError, Event, PageView, User};
use molecule_api::http::HttpError;
use molecule_api_analytics_posthog::{Options, PostHog};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use uuid::Uuid;

#[tokio::test]
async fn posthog_preserves_identity_event_and_group_payloads() {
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
        json!({"event":"$groupidentify","distinct_id":"$group_rust-company_rust-group","properties":{"$group_type":"rust-company","$group_key":"rust-group","$group_set":{}}}),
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
}
