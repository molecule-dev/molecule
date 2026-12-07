use std::collections::BTreeMap;

use axum::extract::{Path, Query, State};
use axum::{Json, Router, routing::post};
use molecule_api::analytics::{Analytics, AnalyticsError, Event, PageView, User};
use molecule_api::http::HttpError;
use molecule_api_analytics_mixpanel::{Mixpanel, Options};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use uuid::Uuid;

#[tokio::test]
async fn mixpanel_normalizes_events_profiles_and_groups() {
    let (observed, mut requests) = mpsc::unbounded_channel::<(String, Value)>();
    let app = Router::new()
        .route("/{operation}", post(ingest))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Mixpanel::new(
        Some("rust-fixture-token".to_owned()),
        Options {
            endpoint: endpoint.clone(),
            group_type: "rust-company".to_owned(),
            ..Options::default()
        },
    )
    .unwrap();
    provider
        .identify(User {
            user_id: "rust-person".to_owned(),
            email: Some("fixture@example.test".to_owned()),
            name: None,
            traits: Some(
                [("plan".to_owned(), json!("rust-paid"))]
                    .into_iter()
                    .collect(),
            ),
        })
        .await
        .unwrap();
    provider
        .track(Event {
            name: "rust-signup".to_owned(),
            anonymous_id: Some("rust-visitor".to_owned()),
            timestamp: Some("2026-01-01T00:00:00.999Z".to_owned()),
            properties: Some(
                [("token".to_owned(), json!("rust-other"))]
                    .into_iter()
                    .collect(),
            ),
            ..Event::default()
        })
        .await
        .unwrap();
    provider
        .page(PageView {
            user_id: Some("rust-person".to_owned()),
            path: Some("/rust-index".to_owned()),
            ..PageView::default()
        })
        .await
        .unwrap();
    provider.group("rust-group", None).await.unwrap();
    for (operation, expected) in [
        (
            "engage",
            json!({"$token":"rust-fixture-token","$distinct_id":"rust-person","$set":{"$email":"fixture@example.test","plan":"rust-paid"}}),
        ),
        (
            "track",
            json!({"event":"rust-signup","properties":{"token":"rust-fixture-token","distinct_id":"rust-visitor","time":1_767_225_600_u64}}),
        ),
        (
            "track",
            json!({"event":"Page View","properties":{"token":"rust-fixture-token","distinct_id":"rust-person","page_path":"/rust-index"}}),
        ),
        (
            "groups",
            json!({"$token":"rust-fixture-token","$group_key":"rust-company","$group_id":"rust-group","$set":{}}),
        ),
    ] {
        assert_eq!(
            requests.try_recv().unwrap(),
            (operation.to_owned(), expected)
        );
    }
    assert_eq!(
        provider
            .track(Event {
                name: "rust-rejected".to_owned(),
                ..Event::default()
            })
            .await,
        Err(AnalyticsError::Transport(HttpError::InvalidResponse))
    );
    assert!(requests.try_recv().is_ok());
    let disabled = Mixpanel::new(
        None,
        Options {
            endpoint,
            ..Options::default()
        },
    )
    .unwrap();
    disabled.group("rust-disabled", None).await.unwrap();
    assert!(requests.try_recv().is_err());
    server.abort();
}

async fn ingest(
    State(sender): State<mpsc::UnboundedSender<(String, Value)>>,
    Path(operation): Path<String>,
    Query(query): Query<BTreeMap<String, String>>,
    Json(records): Json<Vec<Value>>,
) -> Json<Value> {
    assert_eq!(query["verbose"], "1");
    assert_eq!(query["ip"], "0");
    assert_eq!(records.len(), 1);
    let record = records.into_iter().next().unwrap();
    let status = usize::from(record["event"] != "rust-rejected");
    sender.send((operation, record)).unwrap();
    Json(json!({"status":status}))
}

#[tokio::test]
#[ignore = "requires the configured Mixpanel sandbox project token and writes one rust-* event"]
async fn mixpanel_live_rust_sandbox_event() {
    assert!(
        std::env::var("MIXPANEL_TOKEN").is_ok_and(|token| !token.is_empty()),
        "sandbox token is missing"
    );
    let provider = Mixpanel::from_env().unwrap();
    provider
        .track(Event {
            name: "rust-runtime-conformance".to_owned(),
            anonymous_id: Some(format!("rust-{}", Uuid::new_v4())),
            ..Event::default()
        })
        .await
        .unwrap();
}
