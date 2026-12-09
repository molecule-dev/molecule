use std::sync::Arc;

use molecule_api::{
    bond::{Configure, Registry},
    database::Database,
    search::{
        Document, FilterValue, IndexDocument, IndexSchema, SearchClient, SearchClientError,
        SearchProvider, SearchQuery, SuggestOptions,
    },
};
use molecule_api_search::database::{DatabaseSearch, PostgresSearchOptions};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use uuid::Uuid;

#[tokio::test]
async fn sqlite_search_contract() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let provider = DatabaseSearch::sqlite(Arc::new(database));
    contract(Arc::new(provider), "rust-search-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_search_contract() {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated search database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    );
    let provider = DatabaseSearch::postgres(database, PostgresSearchOptions::default()).unwrap();
    let nonce = Uuid::new_v4().simple().to_string();
    let index = format!("rust-search-{}", &nonce[..16]);
    let outcome = {
        let provider = provider.clone();
        let index = index.clone();
        tokio::spawn(async move { contract(Arc::new(provider), &index).await }).await
    };
    provider.delete_index(&index).await.unwrap();
    outcome.unwrap();
}

async fn contract(database_search: Arc<dyn SearchProvider>, index: &str) {
    let registry = Registry::default();
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    let provider = SearchClient::new(&registry);
    let missing = provider.get_document(index, "rust-one").await.unwrap_err();
    assert!(matches!(missing, SearchClientError::NotConfigured { .. }));
    assert_eq!(
        missing.to_string(),
        "Search provider not configured. Bond one first using bond('search', provider)."
    );
    assert!(!provider.has_provider());
    provider.set_provider(database_search.clone()).unwrap();
    assert!(provider.set_provider(database_search).is_err());
    assert!(provider.has_provider());
    assert!(registry.validate_bonds().is_ok());
    assert!(!SearchClient::new(&Registry::default()).has_provider());
    let schema:IndexSchema=serde_json::from_value(json!({
        "fields":{"title":"text","text":"text","kind":"keyword","active":"boolean","popularity":"number"},
        "searchableFields":["title","text","tags"],
        "filterableFields":["kind","active"],"sortableFields":["popularity"]
    })).unwrap();
    provider.create_index(index, Some(&schema)).await.unwrap();
    provider.create_index(index, Some(&schema)).await.unwrap();
    let north = object(json!({
        "title":"<b>Rust apple</b>","text":"Ripe and bright","kind":"fruit","active":true,
        "popularity":10,"tags":["orchard","red"],
    }));
    let south = object(json!({
        "title":"Rust apples","text":"Learn about apples","kind":"fruit","active":true,
        "popularity":2,"tags":["summer"],
    }));
    let other = object(json!({
        "title":"Rust application","text":"Website deployment","kind":"software","active":false,
        "popularity":100,
    }));
    let bulk = provider
        .bulk_index(
            index,
            &[
                IndexDocument {
                    id: "rust-one".into(),
                    document: north.clone(),
                },
                IndexDocument {
                    id: "rust-two".into(),
                    document: south.clone(),
                },
                IndexDocument {
                    id: "rust-three".into(),
                    document: other,
                },
                IndexDocument {
                    id: String::new(),
                    document: Document::new(),
                },
            ],
        )
        .await
        .unwrap();
    assert_eq!((bulk.indexed, bulk.failed), (3, 1));
    assert!(bulk.errors.contains_key(""));
    assert_eq!(
        provider.get_document(index, "rust-one").await.unwrap(),
        Some(north)
    );
    assert!(
        provider
            .get_document(index, "rust-missing")
            .await
            .unwrap()
            .is_none()
    );

    let query: SearchQuery = serde_json::from_value(json!({
        "text":"Rust APP","filters":{"active":true},
        "sort":[{"field":"popularity","direction":"asc"}],"facets":["kind","active","kind"],
        "page":1,"perPage":1,"highlight":true,
    }))
    .unwrap();
    let result = provider.search(index, &query).await.unwrap();
    assert_eq!(result.total, 2);
    assert_eq!(result.hits[0].id, "rust-two");
    let highlights = &result.hits[0].highlights["_content"];
    assert!(highlights[0].contains("<em>"));
    assert!(!highlights[0].contains("<b>"));
    let facets = result.facets.unwrap();
    assert_eq!(facets["kind"][0].value, "fruit");
    assert_eq!(facets["kind"][0].count, 2);
    assert_eq!(facets["active"][0].value, "true");
    let metadata: SearchQuery = serde_json::from_value(json!({
        "text":" ", "filters":{"tags":["orchard","red"]}, "facets":["kind"], "perPage":0,
    }))
    .unwrap();
    let metadata = provider.search(index, &metadata).await.unwrap();
    assert_eq!(metadata.total, 1);
    assert_eq!(metadata.per_page, 0);
    assert!(metadata.hits.is_empty());
    let facets = metadata.facets.unwrap();
    assert_eq!(facets["kind"][0].value, "fruit");
    assert_eq!(facets["kind"][0].count, 1);
    let second = SearchQuery {
        page: std::num::NonZeroU32::new(2).unwrap(),
        ..query
    };
    let second = provider.search(index, &second).await.unwrap();
    assert_eq!(second.hits[0].id, "rust-one");
    assert!(second.hits[0].highlights["_content"][0].contains("<em>"));
    assert!(!second.hits[0].highlights["_content"][0].contains("<b>"));
    assert_eq!(
        provider
            .search(index, &SearchQuery::default())
            .await
            .unwrap()
            .total,
        3
    );
    let punctuation = SearchQuery {
        text: "--/()".into(),
        ..SearchQuery::default()
    };
    assert_eq!(provider.search(index, &punctuation).await.unwrap().total, 0);
    let tag = SearchQuery {
        text: "orch".into(),
        ..SearchQuery::default()
    };
    assert_eq!(
        provider.search(index, &tag).await.unwrap().hits[0].id,
        "rust-one"
    );

    let options = SuggestOptions {
        fields: vec!["missing".into(), "title".into()],
        ..SuggestOptions::default()
    };
    let hints = provider
        .suggest(index, "rust appl", &options)
        .await
        .unwrap();
    assert_eq!(hints.len(), 3);
    assert!(hints.iter().any(|hint| hint.text == "Rust apples"));
    assert!(
        provider
            .suggest(index, "", &options)
            .await
            .unwrap()
            .is_empty()
    );

    provider
        .index(
            index,
            "rust-two",
            &object(json!({"title":"Garden pear","kind":"fruit","popularity":7})),
        )
        .await
        .unwrap();
    let replacement = provider
        .search(
            index,
            &SearchQuery {
                text: "pear".into(),
                ..SearchQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(replacement.hits[0].id, "rust-two");
    let before = provider
        .search(
            index,
            &SearchQuery {
                text: "apple".into(),
                filters: [("kind".into(), FilterValue::Text("fruit".into()))].into(),
                ..SearchQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(before.total, 1);
    provider.delete_document(index, "rust-one").await.unwrap();
    assert!(
        provider
            .get_document(index, "rust-one")
            .await
            .unwrap()
            .is_none()
    );
    let after = provider
        .search(
            index,
            &SearchQuery {
                text: "apple".into(),
                filters: [("kind".into(), FilterValue::Text("fruit".into()))].into(),
                ..SearchQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(after.total, 0);
    provider.delete_index(index).await.unwrap();
    provider.delete_index(index).await.unwrap();
}

fn object(value: Value) -> Document {
    serde_json::from_value(value).unwrap()
}
