use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    search::{Document, IndexDocument, SEARCH, SearchError},
    secrets::{Definitions, SecretValue},
};
use molecule_api_search::{Typesense, TypesenseOptions, register_typesense_definitions};
use serde_json::{Value, json};
use tokio::net::TcpListener;

#[derive(Default)]
struct Node {
    unavailable: bool,
    reads: AtomicUsize,
    creates: AtomicUsize,
    imports: AtomicUsize,
}

fn authenticate(headers: &HeaderMap) {
    assert!(headers["x-typesense-api-key"] == "rust-typesense-fixture");
}

async fn fixture(unavailable: bool) -> (String, Arc<Node>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let node = Arc::new(Node {
        unavailable,
        ..Node::default()
    });
    let router = Router::new()
        .route("/collections", post(|State(node): State<Arc<Node>>, headers: HeaderMap, Json(body): Json<Value>| async move {
            authenticate(&headers);
            assert_eq!(body["name"], "rust-failover");
            node.creates.fetch_add(1, Ordering::Relaxed);
            if node.unavailable { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::CREATED }
        }))
        .route("/collections/rust-failover/documents/{id}", get(|State(node): State<Arc<Node>>, headers: HeaderMap, Path(id): Path<String>| async move {
            authenticate(&headers);
            node.reads.fetch_add(1, Ordering::Relaxed);
            if node.unavailable {
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
            if id == "rust-invalid" {
                return StatusCode::BAD_REQUEST.into_response();
            }
            Json(json!({"id":id,"title":"Rust search fixture"})).into_response()
        }))
        .route("/collections/rust-failover/documents/import", post(|State(node): State<Arc<Node>>, headers: HeaderMap, body: Bytes| async move {
            authenticate(&headers);
            let records = std::str::from_utf8(&body).unwrap().lines().map(|line| serde_json::from_str::<Value>(line).unwrap()).collect::<Vec<_>>();
            assert_eq!(records, [json!({"id":"rust-one","title":"Rust fixture"}),json!({"id":"rust-two","title":"Rust fixture"})]);
            node.imports.fetch_add(1, Ordering::Relaxed);
            if node.unavailable {
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
            "{\"success\":true}\n{\"success\":false,\"code\":400}".into_response()
        }))
        .with_state(node.clone());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (endpoint, node, server)
}

#[tokio::test]
async fn typesense_fails_over_for_reads_and_upserts_with_scoped_credentials() {
    let (first, unavailable, first_server) = fixture(true).await;
    let (second, healthy, second_server) = fixture(false).await;
    let definitions = Definitions::default();
    register_typesense_definitions(&definitions);
    assert!(definitions.get("TYPESENSE_HOST").unwrap().required);
    assert!(definitions.get("TYPESENSE_API_KEY").unwrap().required);

    let options = || TypesenseOptions {
        endpoints: vec![first.clone(), second.clone()],
        api_key: Some(SecretValue::new("rust-typesense-fixture")),
        num_retries: 1,
        ..TypesenseOptions::default()
    };
    let registry = Registry::default();
    let provider = Typesense::application_provider(&registry, options())
        .await
        .unwrap();
    assert!(Arc::ptr_eq(&provider, &registry.require(SEARCH).unwrap()));
    let failed = provider.create_index("rust-failover", None).await;
    assert_eq!(failed, Err(SearchError::Rejected(503)));
    assert_eq!(unavailable.creates.load(Ordering::Relaxed), 1);
    assert_eq!(healthy.creates.load(Ordering::Relaxed), 0);

    for _ in 0..2 {
        let result = provider
            .get_document("rust-failover", "rust-one")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            result,
            Document::from_iter([("title".to_owned(), json!("Rust search fixture"))])
        );
    }
    assert_eq!(
        provider
            .get_document("rust-failover", "rust-invalid")
            .await
            .unwrap_err(),
        SearchError::Rejected(400)
    );
    assert_eq!(unavailable.reads.load(Ordering::Relaxed), 1);
    assert_eq!(healthy.reads.load(Ordering::Relaxed), 3);

    let registry = Registry::default();
    let provider = Typesense::application_provider(&registry, options())
        .await
        .unwrap();
    let documents = ["rust-one", "rust-two"].map(|id| IndexDocument {
        id: id.to_owned(),
        document: Document::from_iter([("title".to_owned(), json!("Rust fixture"))]),
    });
    let imported = provider
        .bulk_index("rust-failover", &documents)
        .await
        .unwrap();
    assert_eq!((imported.indexed, imported.failed), (1, 1));
    assert!(imported.errors.contains_key("rust-two"));
    assert_eq!(unavailable.imports.load(Ordering::Relaxed), 1);
    assert_eq!(healthy.imports.load(Ordering::Relaxed), 1);
    first_server.abort();
    second_server.abort();
}
