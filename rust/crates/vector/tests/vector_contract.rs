use std::num::NonZeroUsize;

use molecule_api::vector::{
    Collection, Condition, Embedding, Filter, Metric, Query, Record, Scalar, VectorError,
    VectorStore,
};
use molecule_api_vector::{Chroma, ChromaOptions, Memory};
use serde_json::json;
use uuid::Uuid;

fn vector(values: &[f32]) -> Embedding {
    Embedding::try_from(values.to_vec()).unwrap()
}

fn record(id: &str, values: &[f32], enabled: bool) -> Record {
    Record {
        id: id.to_owned(),
        embedding: vector(values),
        metadata: json!({ "enabled": enabled, "rank": 3 })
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
    store
        .delete(&name, &[first.id.clone(), "rust-missing".into()])
        .await
        .unwrap();
    assert!(store.query(&name, &query).await.unwrap().is_empty());
    store.delete_collection(&name).await.unwrap();
    assert!(!store.list_collections().await.unwrap().contains(&name));
}

#[tokio::test]
async fn memory_vector_contract() {
    vector_contract(&Memory::default()).await;
    assert!(Embedding::try_from(vec![f32::NAN]).is_err());
    assert!(serde_json::from_str::<Embedding>("[]").is_err());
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
