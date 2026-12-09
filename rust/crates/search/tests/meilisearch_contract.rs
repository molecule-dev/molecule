use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, header},
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    config::{CONFIG, ConfigProvider, Values},
    search::{SEARCH, SearchError, SearchProvider, SearchQuery, SuggestOptions},
    secrets::{self, Definitions, SecretError, SecretValue, SecretValues, SecretsProvider},
};
use molecule_api_search::{Meilisearch, MeilisearchOptions, register_meilisearch_definitions};
use serde_json::{Value, json};
use tokio::net::TcpListener;

struct Settings(String);

impl ConfigProvider for Settings {
    fn get(&self, key: &str) -> Option<SecretValue> {
        (key == "MEILISEARCH_URL").then(|| SecretValue::new(self.0.clone()))
    }

    fn get_all(&self) -> Values {
        Values::from([(
            "MEILISEARCH_URL".to_owned(),
            SecretValue::new(self.0.clone()),
        )])
    }
}

struct ApiKey;

#[async_trait]
impl SecretsProvider for ApiKey {
    fn name(&self) -> &'static str {
        "rust-meilisearch-fixture"
    }

    async fn get_many(&self, keys: &[String]) -> Result<SecretValues, SecretError> {
        Ok(keys
            .iter()
            .map(|key| {
                (
                    key.clone(),
                    (key == "MEILISEARCH_API_KEY").then(|| SecretValue::new("rust-meili-fixture")),
                )
            })
            .collect())
    }

    async fn is_available(&self) -> bool {
        true
    }
}

#[tokio::test]
async fn meilisearch_honors_application_options_and_waits_without_a_zero_deadline() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let polls = Arc::new(AtomicUsize::new(0));
    let fixture =
        Router::new()
            .route(
                "/indexes",
                post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                    assert!(headers[header::AUTHORIZATION] == "Bearer rust-meili-fixture");
                    assert_eq!(body["primaryKey"], "id");
                    let id = match body["uid"].as_str() {
                        Some("rust-no-deadline") => 1,
                        Some("rust-explicit-deadline") => 2,
                        Some("rust-failed-task") => 3,
                        Some("rust-existing-index") => 4,
                        _ => panic!("unexpected Meilisearch fixture index"),
                    };
                    Json(json!({"taskUid": id}))
                }),
            )
            .route(
                "/tasks/{id}",
                get(
                    |State(polls): State<Arc<AtomicUsize>>,
                     headers: HeaderMap,
                     Path(id): Path<u32>| async move {
                        assert!(headers[header::AUTHORIZATION] == "Bearer rust-meili-fixture");
                        if matches!(id, 3 | 4) {
                            let code = if id == 3 { "invalid_index_uid" } else { "index_already_exists" };
                            return Json(json!({"status":"failed","error":{
                                "code":code,"message":"rust-provider-diagnostic"
                            }}));
                        }
                        let status = if id == 1 && polls.fetch_add(1, Ordering::Relaxed) > 0 {
                            "succeeded"
                        } else {
                            "processing"
                        };
                        Json(json!({"status": status}))
                    },
                ),
            )
            .route("/indexes/rust-no-deadline/search", post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                assert!(headers[header::AUTHORIZATION] == "Bearer rust-meili-fixture");
                let response = match body["q"].as_str() {
                    Some("rust-suggest") => r#"{"hits":[{"_private":"rust-private","id":"rust-one","title":"Rust Orchard","category":"rust-flora","_rankingScore":0.6}]}"#,
                    Some(" rust-empty ") => r#"{"hits":null}"#,
                    _ => panic!("unexpected Meilisearch fixture query"),
                };
                ([(header::CONTENT_TYPE, "application/json")], response)
            }))
            .with_state(polls.clone());
    let server = tokio::spawn(async move { axum::serve(listener, fixture).await.unwrap() });

    let definitions = Definitions::default();
    register_meilisearch_definitions(&definitions);
    assert!(!definitions.get("MEILISEARCH_URL").unwrap().required);
    assert!(!definitions.get("MEILISEARCH_API_KEY").unwrap().required);
    assert_eq!(
        definitions
            .get("MEILISEARCH_URL")
            .unwrap()
            .default
            .unwrap()
            .expose(),
        "http://localhost:7700"
    );

    let registry = Registry::default();
    registry.bond(CONFIG, Arc::new(Settings(endpoint.clone())));
    secrets::set_provider(&registry, Arc::new(ApiKey)).unwrap();
    let provider = Meilisearch::application_provider(
        &registry,
        MeilisearchOptions {
            task_timeout: Duration::ZERO,
            ..MeilisearchOptions::default()
        },
    )
    .await
    .unwrap();
    assert!(Arc::ptr_eq(&provider, &registry.require(SEARCH).unwrap()));
    let existing = Meilisearch::application_provider(
        &registry,
        MeilisearchOptions {
            endpoint: Some("invalid".to_owned()),
            ..MeilisearchOptions::default()
        },
    )
    .await
    .unwrap();
    assert!(Arc::ptr_eq(&provider, &existing));
    tokio::time::timeout(
        Duration::from_secs(2),
        provider.create_index("rust-no-deadline", None),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(polls.load(Ordering::Relaxed), 2);
    let failure = provider
        .create_index("rust-failed-task", None)
        .await
        .unwrap_err();
    assert_eq!(
        failure,
        SearchError::FailedProviderTask {
            operation: "Meilisearch createIndex",
            code: Some("invalid_index_uid"),
        }
    );
    assert_eq!(
        failure.to_string(),
        "Meilisearch createIndex failed (invalid_index_uid)"
    );
    provider
        .create_index("rust-existing-index", None)
        .await
        .unwrap();

    let suggestions = provider
        .suggest(
            "rust-no-deadline",
            "rust-suggest",
            &SuggestOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(suggestions.len(), 1);
    assert_eq!(suggestions[0].text, "Rust Orchard");
    assert_eq!(suggestions[0].score, 0.6);
    let empty = provider
        .search(
            "rust-no-deadline",
            &SearchQuery {
                text: " rust-empty ".to_owned(),
                ..SearchQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(empty.total, 0);
    assert!(empty.hits.is_empty());

    let limited = Meilisearch::new(
        &endpoint,
        Some("rust-meili-fixture"),
        Duration::from_millis(20),
    )
    .unwrap();
    assert!(matches!(
        limited.create_index("rust-explicit-deadline", None).await,
        Err(SearchError::TimedOut)
    ));
    server.abort();
}
