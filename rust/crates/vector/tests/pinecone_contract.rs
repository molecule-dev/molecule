use std::{
    collections::BTreeMap,
    num::NonZeroUsize,
    path::Path as FilePath,
    process::Command,
    sync::{Arc, Mutex},
};

use axum::{
    Json, Router,
    extract::{Path, RawQuery, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::{
    secrets::SecretValue,
    vector::{Collection, Embedding, Match, Metric, Query, Record, VectorError, VectorStore},
};
use molecule_api_vector::pinecone::{Pinecone, PineconeOptions};
use serde_json::{Map, Value, json};
use tokio::net::TcpListener;

#[tokio::test]
async fn pinecone_enforces_index_scope_and_normalizes_batch_filter_and_score_contracts() {
    let service = Fixture::open().await;
    let provider = Pinecone::new(
        Some(SecretValue::new("fixture-pinecone-key")),
        PineconeOptions {
            endpoint: service.endpoint.clone(),
            prefix: "rust-".into(),
            ..PineconeOptions::default()
        },
    )
    .unwrap();
    assert_eq!(provider.name(), "pinecone");
    let collection = Collection {
        name: "fixtures".into(),
        dimension: NonZeroUsize::new(3).unwrap(),
        metric: Some(Metric::Euclidean),
    };
    provider.create_collection(&collection).await.unwrap();
    provider.create_collection(&collection).await.unwrap();
    let conflict = Collection {
        dimension: NonZeroUsize::new(2).unwrap(),
        ..collection
    };
    assert_eq!(
        provider.create_collection(&conflict).await.unwrap_err(),
        VectorError::DimensionConflict
    );
    assert_eq!(provider.list_collections().await.unwrap(), ["fixtures"]);
    assert_eq!(
        provider.delete_collection("tenant/a").await.unwrap_err(),
        VectorError::InvalidInput
    );
    let records = (0..101)
        .map(|index| Record {
            id: format!("rust-record-{index}"),
            embedding: embedding(vec![1.0, 2.0, 3.0]),
            metadata: serde_json::from_value(
                json!({"category":"rust-fixture","tag":["rust-first","rust-second"],"rank":index}),
            )
            .unwrap(),
            content: Some(format!("Fixture content {index}")),
        })
        .collect::<Vec<_>>();
    provider.upsert("fixtures", &records).await.unwrap();
    let batches = service.data.batches.lock().unwrap().clone();
    assert_eq!(batches, [100, 1]);

    let invalid = Record {
        id: "rust-invalid".into(),
        embedding: embedding(vec![1.0, 2.0]),
        metadata: Map::new(),
        content: None,
    };
    assert_eq!(
        provider.upsert("fixtures", &[invalid]).await.unwrap_err(),
        VectorError::DimensionConflict
    );
    let invalid = Record {
        id: "rust-no-nested".into(),
        embedding: embedding(vec![1.0, 2.0, 3.0]),
        metadata: serde_json::from_value(json!({"nested":{"rank":1}})).unwrap(),
        content: None,
    };
    assert_eq!(
        provider.upsert("fixtures", &[invalid]).await.unwrap_err(),
        VectorError::InvalidInput
    );
    assert_eq!(service.data.batches.lock().unwrap().as_slice(), &[100, 1]);

    let mut query = Query::new(embedding(vec![1.0, 2.0, 3.0]));
    query.min_score = Some(0.45);
    query.filters = serde_json::from_value(json!([
        {"field":"category","operator":"eq","value":"rust-fixture"},
        {"field":"rank","operator":"gte","value":2}
    ]))
    .unwrap();
    let result = provider.query("fixtures", &query).await.unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].score, 0.5);
    assert_eq!(result[0].record.id, "rust-record-2");
    assert_eq!(result[0].record.metadata["category"], "rust-fixture");
    assert!(!result[0].record.metadata.contains_key("_content"));
    assert_eq!(
        result[0].record.content.as_deref(),
        Some("Fixture content 2")
    );
    let exact = service.data.query.lock().unwrap().clone().unwrap();
    assert_eq!(
        exact["filter"],
        json!({"$and":[{"category":{"$eq":"rust-fixture"}},{"rank":{"$gte":2}}]})
    );
    assert_eq!(exact["includeValues"], true);
    assert_eq!(exact["includeMetadata"], true);

    let ids = [
        "rust-record-100".into(),
        "rust-missing".into(),
        "rust-record-0".into(),
    ];
    let found = provider.fetch("fixtures", &ids).await.unwrap();
    assert_eq!(found[0].id, ids[0]);
    assert_eq!(found[1].id, ids[2]);
    provider
        .delete("fixtures", &[ids[0].clone()])
        .await
        .unwrap();
    assert!(
        provider
            .fetch("fixtures", &[ids[0].clone()])
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        provider.fetch("foreign", &ids).await.unwrap_err(),
        VectorError::InvalidResponse
    );
    provider.delete_collection("fixtures").await.unwrap();
    assert!(provider.list_collections().await.unwrap().is_empty());
}

#[tokio::test]
#[ignore = "requires the exact published Pinecone package and SDK for the loopback contract"]
async fn pinecone_matches_the_published_provider_on_the_same_protocol_fixture() {
    let module = std::env::var_os("MOLECULE_TEST_PINECONE_JS_MODULE").unwrap();
    let service = Fixture::open().await;
    let provider = Pinecone::new(
        Some(SecretValue::new("fixture-pinecone-key")),
        PineconeOptions {
            endpoint: service.endpoint.clone(),
            prefix: "rust-".into(),
            ..PineconeOptions::default()
        },
    )
    .unwrap();
    let publish = |phase: &'static str| {
        let module = module.clone();
        let endpoint = service.endpoint.clone();
        async move {
            let reference =
                FilePath::new(env!("CARGO_MANIFEST_DIR")).join("tests/pinecone-reference.mjs");
            let output = tokio::task::spawn_blocking(move || {
                Command::new("node")
                    .env_clear()
                    .env("PATH", std::env::var_os("PATH").unwrap())
                    .arg(reference)
                    .arg(module)
                    .arg(endpoint)
                    .arg(phase)
                    .output()
                    .unwrap()
            })
            .await
            .unwrap();
            let diagnostics = String::from_utf8_lossy(&output.stderr);
            assert!(
                output.status.success(),
                "published Pinecone failed at {}",
                diagnostics
                    .lines()
                    .find(|line| line.starts_with("rust-pinecone-check-"))
                    .unwrap_or("initialization")
            );
            serde_json::from_slice::<Value>(&output.stdout).unwrap()
        }
    };
    let published = publish("write").await;
    assert_eq!(service.data.batches.lock().unwrap().as_slice(), &[100, 1]);
    provider
        .create_collection(&Collection {
            name: "fixtures".into(),
            dimension: NonZeroUsize::new(3).unwrap(),
            metric: Some(Metric::Euclidean),
        })
        .await
        .unwrap();
    assert_eq!(provider.list_collections().await.unwrap(), ["fixtures"]);
    let query = Query {
        min_score: Some(0.45),
        filters: serde_json::from_value(json!([
            {"field":"category","operator":"eq","value":"rust-fixture"},
            {"field":"rank","operator":"gte","value":2},
        ]))
        .unwrap(),
        ..Query::new(embedding(vec![1.0, 2.0, 3.0]))
    };
    let native = provider.query("fixtures", &query).await.unwrap();
    let reference: Vec<Match> = serde_json::from_value(published["results"].clone()).unwrap();
    assert_eq!(native.len(), 1);
    assert_eq!(reference.len(), 1);
    assert_eq!(native[0].record, reference[0].record);
    assert_eq!(native[0].score, reference[0].score);
    let saved = provider
        .fetch(
            "fixtures",
            &["rust-record-2".into(), "rust-record-100".into()],
        )
        .await
        .unwrap();
    assert_eq!(saved, [native[0].record.clone()]);
    let added = Record {
        id: "rust-native-record".into(),
        embedding: embedding(vec![2.0, 1.0, 3.0]),
        metadata: serde_json::from_value(json!({"rank":2,"enabled":true})).unwrap(),
        content: Some("rust native Pinecone fixture".into()),
    };
    provider
        .upsert("fixtures", std::slice::from_ref(&added))
        .await
        .unwrap();
    let native_read = publish("read-and-delete").await;
    assert_eq!(
        serde_json::from_value::<Vec<Record>>(native_read["records"].clone())
            .unwrap()
            .as_slice(),
        std::slice::from_ref(&added)
    );
    assert!(provider.list_collections().await.unwrap().is_empty());
}

fn embedding(value: Vec<f32>) -> Embedding {
    Embedding::try_from(value).unwrap()
}

#[derive(Default)]
struct Model {
    endpoint: String,
    index: Mutex<Option<Value>>,
    vectors: Mutex<BTreeMap<String, Value>>,
    batches: Mutex<Vec<usize>>,
    query: Mutex<Option<Value>>,
}

struct Fixture {
    endpoint: String,
    data: Arc<Model>,
    server: tokio::task::JoinHandle<()>,
}

impl Fixture {
    async fn open() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let data = Arc::new(Model {
            endpoint: endpoint.clone(),
            ..Model::default()
        });
        let routes = Router::new()
            .route("/indexes", get(list).post(create))
            .route("/indexes/{name}", get(describe).delete(drop_index))
            .route("/vectors/upsert", post(upsert))
            .route("/vectors/fetch", get(fetch))
            .route("/vectors/delete", post(remove))
            .route("/query", post(search))
            .route_layer(middleware::from_fn(authenticate))
            .with_state(data.clone());
        let server = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        Self {
            endpoint,
            data,
            server,
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn authenticate(request: Request, next: Next) -> Response {
    let header = request.headers();
    if header.get("api-key").and_then(|value| value.to_str().ok()) != Some("fixture-pinecone-key")
        || header
            .get("x-pinecone-api-version")
            .and_then(|value| value.to_str().ok())
            != Some("2026-04")
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    next.run(request).await
}

async fn create(State(model): State<Arc<Model>>, Json(body): Json<Value>) -> Response {
    let mut index = model.index.lock().unwrap();
    if index.is_some() {
        return StatusCode::CONFLICT.into_response();
    }
    if body["name"] != "rust-fixtures"
        || body["metric"] != "euclidean"
        || body["spec"] != json!({"serverless":{"cloud":"aws","region":"us-east-1"}})
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let info = json!({"id":"rust-index","name":body["name"],"host":model.endpoint,
        "metric":body["metric"],"dimension":body["dimension"],"status":{"ready":true}});
    *index = Some(info.clone());
    (StatusCode::CREATED, Json(info)).into_response()
}

async fn describe(State(model): State<Arc<Model>>, Path(name): Path<String>) -> Response {
    if name == "rust-foreign" {
        return Json(
            json!({"name":"rust-foreign","host":"https://example.test","metric":"euclidean",
            "dimension":3,"status":{"ready":true}}),
        )
        .into_response();
    }
    let index = model.index.lock().unwrap();
    index
        .as_ref()
        .filter(|index| index["name"] == name)
        .cloned()
        .map_or_else(
            || StatusCode::NOT_FOUND.into_response(),
            |index| Json(index).into_response(),
        )
}

async fn list(State(model): State<Arc<Model>>) -> Json<Value> {
    let mut indexes = vec![json!({"name":"stable-untouched"})];
    indexes.extend(model.index.lock().unwrap().iter().cloned());
    Json(json!({"indexes":indexes}))
}

async fn drop_index(State(model): State<Arc<Model>>, Path(name): Path<String>) -> StatusCode {
    let mut index = model.index.lock().unwrap();
    if index.as_ref().is_some_and(|index| index["name"] == name) {
        *index = None;
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    }
}

async fn upsert(State(model): State<Arc<Model>>, Json(body): Json<Value>) -> Json<Value> {
    let vectors = body["vectors"].as_array().unwrap();
    model.batches.lock().unwrap().push(vectors.len());
    let mut saved = model.vectors.lock().unwrap();
    for vector in vectors {
        saved.insert(vector["id"].as_str().unwrap().to_owned(), vector.clone());
    }
    Json(json!({"upsertedCount":vectors.len()}))
}

async fn search(State(model): State<Arc<Model>>, Json(body): Json<Value>) -> Json<Value> {
    *model.query.lock().unwrap() = Some(body);
    let saved = model.vectors.lock().unwrap();
    let mut close = saved["rust-record-2"].clone();
    close["score"] = 1.into();
    let mut far = saved["rust-record-3"].clone();
    far["score"] = 4.into();
    Json(json!({"matches":[far,close]}))
}

async fn fetch(State(model): State<Arc<Model>>, RawQuery(query): RawQuery) -> Json<Value> {
    let saved = model.vectors.lock().unwrap();
    let vectors = url::form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .filter(|(key, _)| key == "ids")
        .filter_map(|(_, id)| {
            saved
                .get(id.as_ref())
                .map(|value| (id.into_owned(), value.clone()))
        })
        .collect::<BTreeMap<_, _>>();
    Json(json!({"vectors":vectors}))
}

async fn remove(State(model): State<Arc<Model>>, Json(body): Json<Value>) -> Json<Value> {
    let mut saved = model.vectors.lock().unwrap();
    for id in body["ids"].as_array().unwrap() {
        saved.remove(id.as_str().unwrap());
    }
    Json(json!({}))
}
