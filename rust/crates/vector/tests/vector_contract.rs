use std::{num::NonZeroUsize, path::Path, process::Command, sync::Arc};

use axum::{
    Json, Router,
    routing::{get, post},
};
use molecule_api::bond::{Configure, Registry};
use molecule_api::vector::{
    Collection, Condition, Embedding, Filter, Match, Metric, Query, Record, Scalar, VECTOR_STORE,
    VectorError, VectorStore, VectorStoreClient,
};
use molecule_api_vector::{Chroma, ChromaOptions, Memory};
use serde_json::json;
use tokio::net::TcpListener;
use uuid::Uuid;

fn vector(values: &[f32]) -> Embedding {
    Embedding::try_from(values.to_vec()).unwrap()
}

fn record(id: &str, values: &[f32], enabled: bool) -> Record {
    Record {
        id: id.to_owned(),
        embedding: vector(values),
        metadata: json!({ "enabled": enabled, "rank": 3, "group": if enabled { json!(3) } else { json!("rust-fallback") } })
            .as_object()
            .unwrap()
            .clone(),
        content: Some("rust-source text".to_owned()),
    }
}

async fn vector_contract(store: &dyn VectorStore) {
    let name = format!("rust-{}", Uuid::new_v4().simple());
    let mut collection = Collection {
        name: name.clone(),
        dimension: NonZeroUsize::new(3).unwrap(),
        metric: Some(Metric::Cosine),
    };
    store.create_collection(&collection).await.unwrap();
    store.create_collection(&collection).await.unwrap();
    collection.dimension = NonZeroUsize::new(2).unwrap();
    assert_eq!(
        store.create_collection(&collection).await.unwrap_err(),
        VectorError::DimensionConflict
    );
    assert!(store.list_collections().await.unwrap().contains(&name));
    let first = record("rust-first", &[1.0, 0.0, 0.0], true);
    let second = record("rust-second", &[0.0, 1.0, 0.0], false);
    let invalid = record("rust-invalid", &[1.0, 0.0], true);
    assert_eq!(
        store
            .upsert(&name, &[first.clone(), invalid])
            .await
            .unwrap_err(),
        VectorError::DimensionConflict
    );
    assert!(
        store
            .fetch(&name, std::slice::from_ref(&first.id))
            .await
            .unwrap()
            .is_empty()
    );
    store
        .upsert(&name, &[first.clone(), second.clone()])
        .await
        .unwrap();
    let found = store
        .fetch(&name, &[first.id.clone(), "rust-missing".into()])
        .await
        .unwrap();
    assert_eq!(found, std::slice::from_ref(&first));
    let mut query = Query::new(vector(&[1.0, 0.0, 0.0]));
    let matched = store.query(&name, &query).await.unwrap();
    assert_eq!(matched.len(), 2);
    assert_eq!(matched[0].record.id, first.id);
    assert!(matched[0].score >= 0.999);
    assert!(matched[0].score > matched[1].score);
    query.min_score = Some(0.9);
    query.filters = vec![
        Filter {
            field: "enabled".into(),
            condition: Condition::Eq(Scalar::Boolean(true)),
        },
        Filter {
            field: "rank".into(),
            condition: Condition::Gte(2.into()),
        },
    ];
    let bound = store.query(&name, &query).await.unwrap();
    assert_eq!(bound.len(), 1);
    assert_eq!(bound[0].record, first);
    query.min_score = None;
    query.filters = vec![
        serde_json::from_value(json!({
            "field":"group", "operator":"in", "value":[3, "rust-fallback"]
        }))
        .unwrap(),
    ];
    let mixed = store.query(&name, &query).await.unwrap();
    assert_eq!(
        mixed
            .iter()
            .map(|item| item.record.id.as_str())
            .collect::<Vec<_>>(),
        ["rust-first", "rust-second"]
    );
    let membership = query.filters.pop().unwrap();
    query.filters = vec![
        serde_json::from_value(json!({"field":"group", "operator":"in", "value":[]})).unwrap(),
    ];
    assert!(store.query(&name, &query).await.unwrap().is_empty());
    query.filters = vec![membership];
    query.min_score = Some(0.9);
    store
        .delete(&name, &[first.id.clone(), "rust-missing".into()])
        .await
        .unwrap();
    assert!(store.query(&name, &query).await.unwrap().is_empty());
    store.delete_collection(&name).await.unwrap();
    assert!(!store.list_collections().await.unwrap().contains(&name));
}

#[test]
fn vector_core_exposes_the_scoped_bond_and_public_filter_shapes() {
    let registry = Registry::default();
    let client = VectorStoreClient::new(&registry);
    assert!(!client.has_provider());
    assert!(client.provider().is_none());
    let error = client.require_provider().err().unwrap();
    assert_eq!(
        error.to_string(),
        "AIVectorStore provider not configured. Bond a ai-vector-store provider first."
    );
    assert!(std::error::Error::source(&error).is_some());
    assert!(registry.validate_bonds().is_err());

    let first: Arc<dyn VectorStore> = Arc::new(Memory::default());
    let direct: Arc<dyn VectorStore> = Arc::new(Memory::default());
    registry.bond_named(VECTOR_STORE, "rust-named", direct.clone());
    assert!(!client.has_provider());
    client.set_provider(first.clone()).unwrap();
    assert!(registry.validate_bonds().is_ok());
    assert!(client.has_provider());
    assert!(Arc::ptr_eq(&client.require_provider().unwrap(), &first));
    registry.bond(VECTOR_STORE, direct.clone());
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &direct));
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(client.set_provider(first).is_err());
    assert!(!VectorStoreClient::new(&Registry::default()).has_provider());

    let request = json!({
        "embedding": [1.0, 0.0], "topK":3, "minScore":0.75,
        "filter":[{"field":"group", "operator":"in", "value":[3, "rust-other"]},
                  {"field":"active", "operator":"eq", "value":true}]
    });
    let query: Query = serde_json::from_value(request.clone()).unwrap();
    assert_eq!(serde_json::to_value(query).unwrap(), request);
    assert!(
        serde_json::from_value::<Filter>(json!({"field":"group","operator":"in","value":[true]}))
            .is_err()
    );
    let defaults: Query = serde_json::from_value(json!({"embedding":[1.0]})).unwrap();
    assert_eq!(defaults.top_k.get(), 10);
    let collection = json!({"name":"rust-fixture","dimension":2,"metric":"inner_product"});
    assert_eq!(
        serde_json::to_value(serde_json::from_value::<Collection>(collection.clone()).unwrap())
            .unwrap(),
        collection
    );
}

#[tokio::test]
async fn memory_vector_contract() {
    vector_contract(&Memory::default()).await;
    assert!(Embedding::try_from(vec![f32::NAN]).is_err());
    assert!(serde_json::from_str::<Embedding>("[]").is_err());
}

#[tokio::test]
async fn memory_matches_stable_replacement_and_collection_order() {
    let store = Memory::default();
    assert_eq!(store.name(), "memory");
    let name = "rust-a";
    let mut collection = Collection {
        name: "rust-\u{e000}".into(),
        dimension: NonZeroUsize::new(2).unwrap(),
        metric: None,
    };
    store.create_collection(&collection).await.unwrap();
    collection.name = "rust-\u{10000}".into();
    store.create_collection(&collection).await.unwrap();
    collection.name = name.into();
    store.create_collection(&collection).await.unwrap();
    assert_eq!(
        store.list_collections().await.unwrap(),
        [name, "rust-\u{10000}", "rust-\u{e000}"]
    );

    let first = record("rust-z", &[1.0, 0.0], true);
    let second = record("rust-a", &[1.0, 0.0], false);
    store
        .upsert(name, &[first.clone(), second.clone()])
        .await
        .unwrap();
    let mut changed = first.clone();
    changed.content = Some("rust-updated".into());
    store
        .upsert(name, std::slice::from_ref(&changed))
        .await
        .unwrap();
    let mut query = Query::new(vector(&[1.0, 0.0]));
    query.top_k = NonZeroUsize::MIN;
    let initial = store.query(name, &query).await.unwrap();
    assert_eq!(initial[0].record, changed);
    let mut fetched = store
        .fetch(
            name,
            &[second.id.clone(), first.id.clone(), second.id.clone()],
        )
        .await
        .unwrap();
    assert_eq!(fetched, [second.clone(), changed.clone(), second.clone()]);
    fetched[1].content = None;
    assert_eq!(store.query(name, &query).await.unwrap()[0].record, changed);
    store
        .delete(name, std::slice::from_ref(&first.id))
        .await
        .unwrap();
    store.upsert(name, &[first]).await.unwrap();
    assert_eq!(store.query(name, &query).await.unwrap()[0].record, second);
}

#[tokio::test]
async fn memory_exercises_all_metrics_and_filter_operators() {
    let store = Memory::default();
    let name = "rust-metrics";
    let mut collection = Collection {
        name: name.into(),
        dimension: NonZeroUsize::new(2).unwrap(),
        metric: None,
    };
    let mut query = Query::new(vector(&[1.0, 0.0]));
    assert_eq!(
        store.query(name, &query).await.unwrap_err(),
        VectorError::NotFound
    );
    assert_eq!(
        store.upsert(name, &[]).await.unwrap_err(),
        VectorError::NotFound
    );
    assert!(
        store
            .fetch(name, &["rust-zero".into()])
            .await
            .unwrap()
            .is_empty()
    );
    store.delete(name, &["rust-zero".into()]).await.unwrap();
    let mut zero = record("rust-zero", &[0.0, 0.0], false);
    zero.metadata.clear();
    let mut near = record("rust-near", &[1.0, 0.0], true);
    near.metadata.insert("rank".into(), json!(5));
    let mut far = record("rust-far", &[3.0, 0.0], false);
    far.metadata.insert("rank".into(), json!(2));
    let mut text = record("rust-text", &[-1.0, 0.0], false);
    text.metadata.insert("rank".into(), json!("5"));
    let records = [near, far, zero, text];
    for (metric, ids, scores) in [
        (
            None,
            ["rust-near", "rust-far", "rust-zero", "rust-text"],
            [1.0, 1.0, 0.5, 0.0],
        ),
        (
            Some(Metric::Euclidean),
            ["rust-near", "rust-zero", "rust-far", "rust-text"],
            [1.0, 0.5, 1.0 / 3.0, 1.0 / 3.0],
        ),
        (
            Some(Metric::InnerProduct),
            ["rust-far", "rust-near", "rust-zero", "rust-text"],
            [3.0, 1.0, 0.0, -1.0],
        ),
    ] {
        collection.metric = metric;
        store.delete_collection(name).await.unwrap();
        store.create_collection(&collection).await.unwrap();
        let mut alternative = collection.clone();
        alternative.metric = Some(Metric::Cosine);
        store.create_collection(&alternative).await.unwrap();
        store.upsert(name, &records).await.unwrap();
        let results = store.query(name, &query).await.unwrap();
        assert_eq!(
            results
                .iter()
                .map(|result| result.record.id.as_str())
                .collect::<Vec<_>>(),
            ids
        );
        for (result, expected) in results.iter().zip(scores) {
            assert!((result.score - expected).abs() <= f64::EPSILON);
        }
    }
    for (operator, operand, expected) in [
        ("eq", json!(5), vec!["rust-near"]),
        ("ne", json!(5), vec!["rust-far", "rust-text"]),
        ("gt", json!(2), vec!["rust-near"]),
        ("gte", json!(2), vec!["rust-far", "rust-near"]),
        ("lt", json!(5), vec!["rust-far"]),
        ("lte", json!(5), vec!["rust-far", "rust-near"]),
        ("in", json!([2, "5"]), vec!["rust-far", "rust-text"]),
    ] {
        query.filters = serde_json::from_value(
            json!([{ "field": "rank", "operator": operator, "value": operand }]),
        )
        .unwrap();
        let results = store.query(name, &query).await.unwrap();
        assert_eq!(
            results
                .iter()
                .map(|result| result.record.id.as_str())
                .collect::<Vec<_>>(),
            expected
        );
    }
}

#[test]
fn chroma_requires_a_secure_endpoint_for_authentication() {
    assert!(matches!(
        Chroma::new(
            "http://example.test:8000",
            Some("rust-fixture"),
            ChromaOptions::default()
        ),
        Err(VectorError::InvalidConfiguration)
    ));
    assert!(Chroma::new("http://example.test:8000", None, ChromaOptions::default()).is_ok());
}

#[tokio::test]
async fn chroma_sparse_responses_keep_embeddings_scores_and_metadata_aligned() {
    let collections = "/api/v2/tenants/default_tenant/databases/default_database/collections";
    let app = Router::new()
        .route(
            &format!("{collections}/rust-fixture"),
            get(|| async { Json(json!({"id":"rust-id","name":"rust-fixture","dimension":2})) }),
        )
        .route(
            &format!("{collections}/rust-id/query"),
            post(|| async {
                Json(json!({
                    "ids":[["rust-no-embedding","rust-no-distance","rust-match"]],
                    "embeddings":[[null,[0.0,1.0],[1.0,0.0]]],
                    "metadatas":[[null,null,{"_content":"Rust article","rank":3}]],
                    "distances":[[0.9,null,0.2]]
                }))
            }),
        )
        .route(
            &format!("{collections}/rust-id/get"),
            post(|| async {
                Json(json!({
                    "ids":["rust-no-embedding","rust-match"],
                    "embeddings":[null,[1.0,0.0]],
                    "metadatas":[null,{"_content":4,"rank":3}]
                }))
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let store = Chroma::new(
        &endpoint,
        None,
        ChromaOptions {
            collection_prefix: "rust-".to_owned(),
            ..ChromaOptions::default()
        },
    )
    .unwrap();
    let results = store
        .query("fixture", &Query::new(vector(&[1.0, 0.0])))
        .await
        .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].record.id, "rust-match");
    assert_eq!(results[0].score, 0.8);
    assert_eq!(results[0].record.content.as_deref(), Some("Rust article"));
    let records = store
        .fetch(
            "fixture",
            &["rust-no-embedding".to_owned(), "rust-match".to_owned()],
        )
        .await
        .unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].id, "rust-match");
    assert_eq!(records[0].metadata["rank"], 3);
    assert!(records[0].content.is_none());
    server.abort();
}

#[tokio::test]
#[ignore = "requires an isolated Chroma instance in CHROMA_URL"]
async fn chroma_live_vector_contract() {
    let store = Chroma::from_environment(ChromaOptions {
        collection_prefix: "rust-".into(),
        ..ChromaOptions::default()
    })
    .unwrap();
    vector_contract(&store).await;
}

#[tokio::test]
#[ignore = "requires the pinned published Chroma provider and an isolated loopback Chroma server"]
async fn chroma_shares_collections_with_the_published_provider() {
    let endpoint = std::env::var("CHROMA_URL").unwrap();
    let url = url::Url::parse(&endpoint).expect("isolated Chroma endpoint");
    assert!(matches!(url.scheme(), "http" | "https"));
    assert!(matches!(
        url.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]")
    ));
    assert!(
        url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && url.path() == "/"
    );
    let module = std::env::var_os("MOLECULE_TEST_CHROMA_JS_MODULE").unwrap();
    let prefix = format!("rust-chroma-{}-", Uuid::new_v4().simple());
    let store = Arc::new(
        Chroma::new(
            &endpoint,
            None,
            ChromaOptions {
                collection_prefix: prefix.clone(),
                ..ChromaOptions::default()
            },
        )
        .unwrap(),
    );
    let verification = {
        let store = store.clone();
        tokio::spawn(
            async move { shared_chroma_contract(&store, &endpoint, &prefix, module).await },
        )
    }
    .await;
    for name in ["native", "published", "disposable"] {
        let result = store.delete_collection(name).await;
        assert!(matches!(result, Ok(()) | Err(VectorError::NotFound)));
    }
    verification.unwrap();
    assert!(store.list_collections().await.unwrap().is_empty());
}

async fn shared_chroma_contract(
    store: &Chroma,
    endpoint: &str,
    prefix: &str,
    module: std::ffi::OsString,
) {
    for name in ["native", "disposable"] {
        store
            .create_collection(&Collection {
                name: name.to_owned(),
                dimension: NonZeroUsize::new(3).unwrap(),
                metric: Some(Metric::Cosine),
            })
            .await
            .unwrap();
    }
    let first = record("rust-native", &[1.0, 0.0, 0.0], true);
    let removed = record("rust-native-drop", &[0.0, 0.0, 1.0], false);
    store
        .upsert("native", &[first.clone(), removed])
        .await
        .unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/chroma-reference.mjs");
    let endpoint = endpoint.to_owned();
    let prefix = prefix.to_owned();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(fixture)
            .arg(module)
            .arg(endpoint)
            .arg(prefix)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    let diagnostics = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "published Chroma failed at {}",
        diagnostics
            .lines()
            .find(|line| line.starts_with("rust-chroma-check-"))
            .unwrap_or("initialization")
    );
    let reference: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        serde_json::from_value::<Vec<Record>>(reference["initial"].clone())
            .unwrap()
            .as_slice(),
        std::slice::from_ref(&first),
    );
    let native_query = Query::new(vector(&[1.0, 0.0, 0.0]));
    let native = store.query("native", &native_query).await.unwrap();
    let published = serde_json::from_value::<Vec<Match>>(reference["nativeQuery"].clone()).unwrap();
    assert_eq!(native.len(), 2);
    assert_eq!(native.len(), published.len());
    for (native, published) in native.iter().zip(&published) {
        assert_eq!(native.record, published.record);
        assert!((native.score - published.score).abs() < 1e-6);
    }
    assert_eq!(native[0].record, first);
    let found = store
        .fetch(
            "native",
            &["rust-native-drop".into(), "rust-published".into()],
        )
        .await
        .unwrap();
    assert_eq!(
        found,
        serde_json::from_value::<Vec<Record>>(reference["publishedOnNative"].clone()).unwrap()
    );
    let mut query = Query::new(vector(&[2.0, 0.0, 0.0]));
    query.min_score = Some(0.99);
    query.filters = vec![Filter {
        field: "rank".into(),
        condition: Condition::Gte(4.into()),
    }];
    let matched = store.query("published", &query).await.unwrap();
    let expected: Vec<Match> = serde_json::from_value(reference["publishedQuery"].clone()).unwrap();
    assert_eq!(matched.len(), 1);
    assert_eq!(expected.len(), 1);
    assert_eq!(matched[0].record, expected[0].record);
    assert!((matched[0].score - expected[0].score).abs() < 1e-6);
    assert_eq!(
        store.list_collections().await.unwrap(),
        ["native", "published"]
    );
    store
        .delete("published", &["rust-published-main".into()])
        .await
        .unwrap();
    assert!(
        store
            .fetch("published", &["rust-published-main".into()])
            .await
            .unwrap()
            .is_empty()
    );
}
