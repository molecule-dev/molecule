use std::{
    collections::BTreeMap,
    path::Path as FilePath,
    process::Command,
    sync::{Arc, Mutex},
};

use axum::extract::{Path, Query, State};
use axum::{Json, Router, routing::post};
use molecule_api::analytics::{Analytics, AnalyticsError, Event, PageView, Properties, User};
use molecule_api::http::HttpError;
use molecule_api::logger::{Entry, Level, Logger};
use molecule_api::secrets::Definitions;
use molecule_api_analytics_mixpanel::{Mixpanel, Options};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use uuid::Uuid;

#[derive(Default)]
struct Logs(Mutex<Vec<RecordedLog>>);

struct RecordedLog {
    level: Level,
    message: String,
    fields: Properties,
}

impl Logger for Logs {
    fn emit(&self, entry: Entry<'_>) {
        self.0.lock().unwrap().push(RecordedLog {
            level: entry.level,
            message: entry.message.to_owned(),
            fields: entry.fields.clone(),
        });
    }
}

#[tokio::test]
async fn mixpanel_normalizes_events_profiles_and_groups() {
    let definitions = Definitions::default();
    Mixpanel::register_secrets(&definitions);
    let token = definitions.get("MIXPANEL_TOKEN").unwrap();
    assert!(token.required);
    assert_eq!(
        token.help_url.as_deref(),
        Some("https://mixpanel.com/settings/project")
    );
    let (observed, mut requests) = mpsc::unbounded_channel::<(String, Value)>();
    let app = Router::new()
        .route("/{operation}", post(ingest))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let logs = Arc::new(Logs::default());
    let provider = Mixpanel::new_with_logger(
        Some("rust-fixture-token".to_owned()),
        Options {
            endpoint: endpoint.clone(),
            group_type: "rust-company".to_owned(),
            ..Options::default()
        },
        logs.clone(),
        true,
    )
    .unwrap();
    send_fixture_operations(&provider).await;
    for (operation, expected) in [
        (
            "engage",
            json!({"$token":"rust-fixture-token","$distinct_id":"rust-person","$ip":"192.0.2.10","$ignore_time":true,"$set":{"$email":"fixture@example.test","plan":"rust-paid"}}),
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
        (
            "groups",
            json!({"$token":"rust-fixture-token","$group_key":"rust-company","$group_id":"rust-profile-modifiers","$ip":null,"$set":{"$ignore_time":false}}),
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
                name: "rust-invalid-time".to_owned(),
                properties: Some(serde_json::Map::from_iter([(
                    "time".to_owned(),
                    json!("invalid")
                )])),
                ..Event::default()
            })
            .await,
        Err(AnalyticsError::Transport(HttpError::InvalidRequest))
    );
    assert!(requests.try_recv().is_err());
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
    let disabled = Mixpanel::new_with_logger(
        None,
        Options {
            endpoint,
            ..Options::default()
        },
        logs.clone(),
        true,
    )
    .unwrap();
    disabled.group("rust-disabled", None).await.unwrap();
    assert!(requests.try_recv().is_err());
    let recorded = logs.0.lock().unwrap();
    assert_eq!(recorded.len(), 7);
    for (entry, operation) in recorded[..6]
        .iter()
        .zip(["engage", "track", "track", "groups", "groups", "track"])
    {
        assert_eq!(entry.level, Level::Debug);
        assert_eq!(entry.message, "Sending Mixpanel analytics");
        assert_eq!(
            entry.fields,
            serde_json::Map::from_iter([("operation".to_owned(), json!(operation))])
        );
    }
    assert_eq!(recorded[6].level, Level::Warn);
    assert!(recorded[6].message.contains("MIXPANEL_TOKEN is not set"));
    assert!(
        recorded[6]
            .message
            .contains("https://mixpanel.com/settings/project")
    );
    assert!(recorded[6].fields.is_empty());
    server.abort();
}

async fn send_fixture_operations(provider: &Mixpanel) {
    provider
        .identify(User {
            user_id: "rust-person".to_owned(),
            email: Some("fixture@example.test".to_owned()),
            name: None,
            traits: Some(
                [
                    ("plan".to_owned(), json!("rust-paid")),
                    ("ip".to_owned(), json!("192.0.2.10")),
                    ("$ignore_time".to_owned(), json!(true)),
                ]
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
    provider
        .group(
            "rust-profile-modifiers",
            Some(serde_json::Map::from_iter([
                ("ip".to_owned(), Value::Null),
                ("$ignore_time".to_owned(), json!(false)),
            ])),
        )
        .await
        .unwrap();
    provider.flush().await.unwrap();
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
#[ignore = "requires the exact published Mixpanel provider"]
async fn mixpanel_matches_published_event_and_profile_operations() {
    let entry = std::env::var_os("MOLECULE_TEST_MIXPANEL_JS_MODULE")
        .expect("set MOLECULE_TEST_MIXPANEL_JS_MODULE to the installed package entry");
    let script = FilePath::new(env!("CARGO_MANIFEST_DIR")).join("tests/mixpanel-reference.mjs");
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(script)
            .arg(entry)
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "published Mixpanel comparison failed"
    );
    let expected: Vec<(String, Value)> = serde_json::from_slice(&output.stdout).unwrap();

    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/{operation}", post(ingest))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Mixpanel::new(
        Some("rust-fixture-token".into()),
        Options {
            endpoint,
            group_type: "rust-company".into(),
            ..Options::default()
        },
    )
    .unwrap();
    send_fixture_operations(&provider).await;
    assert_eq!(
        provider
            .track(Event {
                name: "rust-rejected".to_owned(),
                ..Event::default()
            })
            .await,
        Err(AnalyticsError::Transport(HttpError::InvalidResponse))
    );
    let actual: Vec<_> = std::iter::from_fn(|| requests.try_recv().ok()).collect();
    assert_eq!(actual, expected);
    server.abort();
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
