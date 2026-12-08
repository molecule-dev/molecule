use std::num::NonZeroUsize;
use std::sync::Arc;

use molecule_api::data_store::Identifier;
use molecule_api::database::Database;
use molecule_api::vector::{
    Collection, Condition, Embedding, Filter, Membership, Metric, Query, Record, Scalar,
    VectorError, VectorStore,
};
use molecule_api_sqlx::{FailureReporter, Postgres};
use molecule_api_vector::{Pgvector, PgvectorOptions};
use serde_json::{Map, json};
use url::Url;
use uuid::Uuid;

fn embed(values: &[f32]) -> Embedding {
    Embedding::try_from(values.to_vec()).unwrap()
}

fn record(id: &str, values: &[f32], region: &str, priority: i64) -> Record {
    let metadata = Map::from_iter([
        ("rust-region'key".to_owned(), json!(region)),
        ("priority".to_owned(), json!(priority)),
    ]);
    Record {
        id: id.to_owned(),
        embedding: embed(values),
        metadata,
        content: Some("rust-content".to_owned()),
    }
}

fn collection(name: &str, dimension: usize, metric: Metric) -> Collection {
    Collection {
        name: name.to_owned(),
        dimension: NonZeroUsize::new(dimension).unwrap(),
        metric: Some(metric),
    }
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database with pgvector named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn pgvector_live_collection_and_similarity_contract() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the disposable PostgreSQL URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL test URL is invalid"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let db: Arc<dyn Database> = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .unwrap(),
    );
    let prefix = format!("rust-{}_", Uuid::new_v4());
    let store = Pgvector::open(
        db.clone(),
        PgvectorOptions {
            table_prefix: prefix.clone(),
            ..PgvectorOptions::default()
        },
    )
    .await
    .unwrap();
    assert!(store.list_collections().await.unwrap().is_empty());
    let col = collection("rust-target", 2, Metric::Cosine);
    let (a, b) = tokio::join!(store.create_collection(&col), store.create_collection(&col));
    a.unwrap();
    b.unwrap();
    assert_eq!(store.list_collections().await.unwrap(), ["rust-target"]);
    assert_eq!(
        store
            .create_collection(&collection("rust-target", 3, Metric::Cosine))
            .await,
        Err(VectorError::DimensionConflict)
    );
    assert!(
        store
            .create_collection(&collection("rust_target", 2, Metric::Euclidean))
            .await
            .is_err()
    );
    store.delete_collection("rust_target").await.unwrap();
    let good = record("rust-near", &[1.0, 0.0], "rust-eu", 5);
    let rejected = record("rust-invalid", &[0.0, 1.0, 1.0], "rust-eu", 0);
    assert_eq!(
        store.upsert("rust-target", &[good.clone(), rejected]).await,
        Err(VectorError::DimensionConflict)
    );
    assert!(
        store
            .fetch("rust-target", &["rust-near".to_owned()])
            .await
            .unwrap()
            .is_empty()
    );
    store
        .upsert(
            "rust-target",
            &[
                good.clone(),
                record("rust-side", &[0.0, 1.0], "rust-us", 1),
                record("rust-far", &[-1.0, 0.0], "rust-eu", 3),
            ],
        )
        .await
        .unwrap();
    assert_eq!(
        store
            .fetch(
                "rust-target",
                &["rust-near".to_owned(), "rust-missing".to_owned()]
            )
            .await
            .unwrap(),
        std::slice::from_ref(&good)
    );
    let mut query = Query::new(embed(&[1.0, 0.0]));
    let hits = store.query("rust-target", &query).await.unwrap();
    assert_eq!(
        hits.iter()
            .map(|hit| (hit.record.id.as_str(), hit.score))
            .collect::<Vec<_>>(),
        [("rust-near", 1.0), ("rust-side", 0.0), ("rust-far", -1.0)]
    );
    query.filters = vec![
        Filter {
            field: "rust-region'key".to_owned(),
            condition: Condition::Eq(Scalar::Text("rust-eu".to_owned())),
        },
        Filter {
            field: "priority".to_owned(),
            condition: Condition::Gte(3.into()),
        },
    ];
    query.min_score = Some(0.9);
    let filtered = store.query("rust-target", &query).await.unwrap();
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].record, good);
    query.filters = vec![
        serde_json::from_value(json!({
            "field":"rust-region'key", "operator":"in", "value":[7, "rust-us"]
        }))
        .unwrap(),
    ];
    query.min_score = None;
    assert_eq!(
        store.query("rust-target", &query).await.unwrap()[0]
            .record
            .id,
        "rust-side"
    );
    store
        .delete("rust-target", &["rust-side".to_owned()])
        .await
        .unwrap();
    assert!(store.query("rust-target", &query).await.unwrap().is_empty());
    query.filters[0].condition = Condition::In(Membership::Numbers(Vec::new()));
    assert!(store.query("rust-target", &query).await.unwrap().is_empty());
    let replacement = record("rust-near", &[0.8, 0.6], "rust-us", 7);
    store
        .upsert("rust-target", std::slice::from_ref(&replacement))
        .await
        .unwrap();
    assert_eq!(
        store
            .fetch("rust-target", &["rust-near".to_owned()])
            .await
            .unwrap(),
        [replacement]
    );
    store.delete_collection("rust-target").await.unwrap();
    assert!(matches!(
        store.query("rust-target", &query).await,
        Err(VectorError::NotFound)
    ));

    for (name, metric, score) in [
        ("rust-euclidean", Metric::Euclidean, 0.5),
        ("rust-inner", Metric::InnerProduct, 2.0),
    ] {
        store
            .create_collection(&collection(name, 2, metric))
            .await
            .unwrap();
        store
            .upsert(name, &[record("rust-fixture", &[2.0, 0.0], "rust-eu", 1)])
            .await
            .unwrap();
        let hits = store
            .query(name, &Query::new(embed(&[1.0, 0.0])))
            .await
            .unwrap();
        assert_eq!(hits[0].score, score);
        store.delete_collection(name).await.unwrap();
    }
    assert!(store.list_collections().await.unwrap().is_empty());
    let registry = Identifier::new(format!("{prefix}collections")).unwrap();
    db.query(&format!("DROP TABLE public.{registry}"), &[])
        .await
        .unwrap();
    db.close().await;
}
