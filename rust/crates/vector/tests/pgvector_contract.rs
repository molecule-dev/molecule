use std::num::NonZeroUsize;
use std::process::Command;
use std::sync::Arc;

use molecule_api::data_store::Identifier;
use molecule_api::database::Database;
use molecule_api::vector::{
    Collection, Condition, Embedding, Filter, Match, Membership, Metric, Query, Record, Scalar,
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

fn run_published_provider(url: &str, schema: &str, prefix: &str, stage: &str) -> Vec<u8> {
    let module = std::env::var_os("MOLECULE_TEST_PGVECTOR_JS_MODULE")
        .expect("set the published pgvector module path");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").expect("node is in PATH"))
        .env("MOLECULE_TEST_POSTGRESQL_URL", url)
        .env("MOLECULE_TEST_PGVECTOR_JS_MODULE", module)
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/pgvector_reference.mjs"
        ))
        .args([stage, schema, prefix])
        .output()
        .expect("the published pgvector fixture starts");
    assert!(output.status.success(), "published pgvector {stage} failed");
    output.stdout
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL with pgvector and the pinned published Node provider"]
async fn pgvector_native_and_published_providers_share_live_collections() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the disposable PostgreSQL URL");
    let parsed = Url::parse(&url).expect("the PostgreSQL test URL is valid");
    assert!(parsed.path().starts_with("/rust-"));
    let db: Arc<dyn Database> = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .unwrap(),
    );
    let prefix = format!("rust-{}_", Uuid::new_v4().simple());
    let schema = format!("rust-{}", Uuid::new_v4().simple());
    let schema_name = Identifier::new(&schema).unwrap();
    db.query(&format!("CREATE SCHEMA {schema_name}"), &[])
        .await
        .unwrap();
    run_published_provider(&url, &schema, &prefix, "seed");
    let store = Pgvector::open(
        db.clone(),
        PgvectorOptions {
            schema: schema.clone(),
            table_prefix: prefix.clone(),
            default_metric: Metric::InnerProduct,
        },
    )
    .await
    .unwrap();
    assert_eq!(store.name(), "pgvector");
    assert_eq!(store.list_collections().await.unwrap(), ["rust-from-node"]);
    store.upsert("rust-absent", &[]).await.unwrap();
    assert!(store.fetch("rust-absent", &[]).await.unwrap().is_empty());
    store.delete("rust-absent", &[]).await.unwrap();

    let source = "rust-from-node";
    let mut query = Query::new(embed(&[1.0, 0.0]));
    query.min_score = Some(0.4);
    let found = store.query(source, &query).await.unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].score, 0.5);
    assert_eq!(
        serde_json::to_value(&found[0].record).unwrap(),
        json!({
            "id":"rust-node-near", "embedding":[2.0, 0.0],
            "metadata":{"group":"rust-source", "priority":5}, "content":"rust-original"
        })
    );
    let comparisons: Vec<(Filter, Vec<Match>)> = serde_json::from_slice(&run_published_provider(
        &url,
        &schema,
        &prefix,
        "compare-filters",
    ))
    .unwrap();
    assert_eq!(comparisons.len(), 9);
    for (filter, expected) in comparisons {
        let query = Query {
            filters: vec![filter],
            ..Query::new(embed(&[1.0, 0.0]))
        };
        let actual = store.query(source, &query).await.unwrap();
        assert_eq!(actual.len(), expected.len());
        for (actual, expected) in actual.iter().zip(expected) {
            assert_eq!(actual.record, expected.record);
            assert_eq!(actual.score, expected.score);
        }
    }

    let update = serde_json::from_value(json!({
        "id":"rust-node-near", "embedding":[1,0],
        "metadata":{"group":"rust-updated", "priority":7}, "content":"rust-edited"
    }))
    .unwrap();
    store.upsert(source, &[update]).await.unwrap();
    let native = "rust-from-native";
    store
        .create_collection(&Collection {
            metric: None,
            ..collection(native, 2, Metric::Cosine)
        })
        .await
        .unwrap();
    let no_metadata =
        serde_json::from_value(json!({"id":"rust-native-first", "embedding":[3,0]})).unwrap();
    store.upsert(native, &[no_metadata]).await.unwrap();

    run_published_provider(&url, &schema, &prefix, "verify");
    assert_eq!(store.list_collections().await.unwrap(), [source]);
    assert!(
        store
            .fetch(source, &["rust-node-unadorned".to_owned()])
            .await
            .unwrap()
            .is_empty()
    );
    store.delete_collection(source).await.unwrap();
    assert!(store.list_collections().await.unwrap().is_empty());
    let registry = Identifier::new(format!("{prefix}collections")).unwrap();
    db.query(&format!("DROP TABLE {schema_name}.{registry}"), &[])
        .await
        .unwrap();
    db.query(&format!("DROP SCHEMA {schema_name}"), &[])
        .await
        .unwrap();
    db.close().await;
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
    let options = || PgvectorOptions {
        table_prefix: prefix.clone(),
        ..PgvectorOptions::default()
    };
    let (store, concurrent) = tokio::join!(
        Pgvector::open(db.clone(), options()),
        Pgvector::open(db.clone(), options()),
    );
    let store = store.unwrap();
    assert!(
        concurrent
            .unwrap()
            .list_collections()
            .await
            .unwrap()
            .is_empty()
    );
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
