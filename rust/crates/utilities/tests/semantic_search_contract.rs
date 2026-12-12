use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use molecule_api::bond::Registry;
use molecule_api::embeddings::{Batch, EMBEDDINGS, Embedder, InputType, Options, Usage};
use molecule_api::http::HttpError;
use molecule_api::vector::{Condition, Embedding, Filter, Scalar, VECTOR_STORE};
use molecule_api_utilities::semantic_search::{
    Document, Error, IndexDocuments, IndexResult, SearchParams, index_documents, remove_documents,
    search,
};
use molecule_api_vector::Memory;
use serde_json::json;

#[derive(Default)]
struct Fixture(Mutex<Vec<Options>>);

#[async_trait]
impl Embedder for Fixture {
    fn name(&self) -> &'static str {
        "rust-embedding-fixture"
    }

    async fn embed(&self, inputs: &[String], options: Options) -> Result<Batch, HttpError> {
        self.0.lock().unwrap().push(options);
        let embeddings = inputs
            .iter()
            .filter(|input| !input.starts_with("rust-drop-batch"))
            .map(|input| {
                let components = if input.contains("rust-other-dimension") {
                    vec![1.0, 0.0, 0.0]
                } else if input.contains("rust-apple") {
                    vec![1.0, 0.0]
                } else if input.contains("rust-pear") {
                    vec![0.8, 0.6]
                } else {
                    vec![0.0, 1.0]
                };
                Embedding::try_from(components).unwrap()
            })
            .collect();
        Ok(Batch {
            embeddings,
            model: "rust-fixture-model".to_owned(),
            usage: Usage::default(),
        })
    }
}

fn document(id: &str, text: &str, category: &str) -> Document {
    Document {
        id: id.to_owned(),
        text: text.to_owned(),
        metadata: json!({"category":category}).as_object().unwrap().clone(),
    }
}

fn index(collection: &str, documents: Vec<Document>) -> IndexDocuments {
    IndexDocuments {
        collection: collection.to_owned(),
        documents,
        model: None,
    }
}

fn request() -> SearchParams {
    SearchParams {
        collection: "rust-semantic".to_owned(),
        query: "rust-apple query".to_owned(),
        top_k: None,
        filter: Vec::new(),
        min_score: None,
        model: None,
    }
}

#[tokio::test]
async fn semantic_search_ranks_and_filters_original_content_and_applies_overrides() {
    let registry = Registry::default();
    let embedding = Arc::new(Fixture::default());
    registry.bond(EMBEDDINGS, embedding.clone());
    registry.bond(VECTOR_STORE, Arc::new(Memory::default()));
    let corpus = vec![
        document("rust-a", "rust-apple document", "rust-fruit"),
        document("rust-b", "rust-pear document", "rust-fruit"),
        document("rust-c", "rust-car document", "rust-vehicles"),
    ];
    assert_eq!(
        index_documents(&registry, index("rust-semantic", corpus))
            .await
            .unwrap(),
        IndexResult {
            indexed: 3,
            dimension: 2
        }
    );
    let hits = search(&registry, request()).await.unwrap();
    assert_eq!(
        hits.iter().map(|hit| hit.id.as_str()).collect::<Vec<_>>(),
        ["rust-a", "rust-b", "rust-c"]
    );
    assert_eq!(hits[0].content.as_deref(), Some("rust-apple document"));
    assert_eq!(hits[0].metadata["category"], "rust-fruit");
    assert!(hits[0].score > hits[1].score && hits[1].score > hits[2].score);
    let mut filtered = request();
    filtered.top_k = NonZeroUsize::new(1);
    filtered.min_score = Some(0.7);
    filtered.filter.push(Filter {
        field: "category".to_owned(),
        condition: Condition::Eq(Scalar::Text("rust-fruit".to_owned())),
    });
    filtered.model = Some("rust-override".to_owned());
    let hits = search(&registry, filtered).await.unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, "rust-a");
    let mut revised = index(
        "rust-semantic",
        vec![document("rust-a", "rust-apple revised", "rust-fruit")],
    );
    revised.model = Some("rust-index-model".to_owned());
    assert_eq!(
        index_documents(&registry, revised).await.unwrap().indexed,
        1
    );
    let hits = search(&registry, request()).await.unwrap();
    assert_eq!(hits[0].content.as_deref(), Some("rust-apple revised"));
    remove_documents(&registry, "rust-semantic", &["rust-a".to_owned()])
        .await
        .unwrap();
    let hits = search(&registry, request()).await.unwrap();
    assert_eq!(
        hits.iter().map(|hit| hit.id.as_str()).collect::<Vec<_>>(),
        ["rust-b", "rust-c"]
    );

    let calls = embedding.0.lock().unwrap();
    assert_eq!(calls[0].input_type, Some(InputType::Document));
    assert_eq!(calls[1].input_type, Some(InputType::Query));
    assert_eq!(calls[2].model.as_deref(), Some("rust-override"));
    assert_eq!(calls[2].input_type, None);
    assert_eq!(calls[3].model.as_deref(), Some("rust-index-model"));
}

#[tokio::test]
async fn semantic_search_short_circuits_empty_batches_and_rejects_malformed_vectors() {
    let registry = Registry::default();
    assert_eq!(
        index_documents(&registry, index("rust-empty", Vec::new()))
            .await
            .unwrap(),
        IndexResult::default()
    );
    assert!(matches!(
        search(&registry, request()).await,
        Err(Error::MissingBond(_))
    ));
    registry.bond(EMBEDDINGS, Arc::new(Fixture::default()));
    let vectors = Arc::new(Memory::default());
    registry.bond(VECTOR_STORE, vectors);
    for invalid in ["rust-drop-batch", "rust-other-dimension"] {
        let batch = index(
            "rust-invalid-batch",
            vec![
                document("rust-a", "rust-apple", "rust-fruit"),
                document("rust-b", invalid, "rust-fruit"),
            ],
        );
        assert!(matches!(
            index_documents(&registry, batch).await,
            Err(Error::InvalidBatch)
        ));
    }
    let store = registry.require(VECTOR_STORE).unwrap();
    assert!(store.list_collections().await.unwrap().is_empty());
    remove_documents(&registry, "rust-missing", &["rust-a".to_owned()])
        .await
        .unwrap();

    let (a, b) = tokio::join!(
        index_documents(
            &registry,
            index(
                "rust-concurrent",
                vec![document("rust-a", "rust-apple", "rust-fruit")]
            )
        ),
        index_documents(
            &registry,
            index(
                "rust-concurrent",
                vec![document("rust-b", "rust-pear", "rust-fruit")]
            )
        ),
    );
    assert_eq!(a.unwrap().indexed + b.unwrap().indexed, 2);
    assert_eq!(store.list_collections().await.unwrap(), ["rust-concurrent"]);
    assert_eq!(
        store
            .fetch(
                "rust-concurrent",
                &["rust-a".to_owned(), "rust-b".to_owned()]
            )
            .await
            .unwrap()
            .len(),
        2
    );
}
