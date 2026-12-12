use std::collections::BTreeMap;

use molecule_api::search::{
    Direction, Document, FieldType, FilterValue, IndexDocument, IndexSchema, SearchProvider,
    SearchQuery, SortField, SuggestOptions,
};
use molecule_api_search::{Meilisearch, Typesense};
use serde_json::json;
use uuid::Uuid;

fn document(title: &str, category: &str, rank: u32) -> Document {
    json!({ "title": title, "category": category, "rank": rank })
        .as_object()
        .unwrap()
        .clone()
}

async fn search_contract(provider: &dyn SearchProvider) {
    let name = format!("rust-{}", Uuid::new_v4().simple());
    let schema = IndexSchema {
        fields: BTreeMap::from([
            ("title".into(), FieldType::Text),
            ("category".into(), FieldType::Keyword),
            ("rank".into(), FieldType::Number),
        ]),
        searchable_fields: Some(vec!["title".into()]),
        sortable_fields: vec!["rank".into()],
        filterable_fields: vec!["category".into()],
    };
    provider.create_index(&name, Some(&schema)).await.unwrap();
    provider.create_index(&name, Some(&schema)).await.unwrap();
    let mut first = document("Apple tart", "rust-dessert", 1);
    first.insert("id".into(), json!("rust-ignored"));
    provider.index(&name, "rust-apple", &first).await.unwrap();
    let indexed = provider
        .bulk_index(
            &name,
            &[
                IndexDocument {
                    id: "rust-pear".into(),
                    document: document("Pear tart", "rust-dessert", 2),
                },
                IndexDocument {
                    id: "rust-juice".into(),
                    document: document("Apple juice", "rust-drink", 3),
                },
            ],
        )
        .await
        .unwrap();
    assert_eq!((indexed.indexed, indexed.failed), (2, 0));
    let result = provider
        .search(
            &name,
            &SearchQuery {
                text: "    ".into(),
                filters: BTreeMap::from([(
                    "category".into(),
                    FilterValue::Text("rust-dessert".into()),
                )]),
                sort: vec![SortField {
                    field: "rank".into(),
                    direction: Direction::Desc,
                }],
                facets: vec!["category".into()],
                per_page: 1,
                ..SearchQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(result.total, 2);
    assert_eq!(result.hits.len(), 1);
    assert_eq!(result.hits[0].id, "rust-pear");
    let counts = &result.facets.unwrap()["category"];
    assert!(
        counts
            .iter()
            .any(|entry| entry.value == "rust-dessert" && entry.count == 2)
    );
    let result = provider
        .search(
            &name,
            &SearchQuery {
                text: "apple".into(),
                highlight: true,
                ..SearchQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(result.total, 2);
    assert!(result.hits.iter().any(|hit| hit.id == "rust-apple"
        && hit.score > 0.0
        && hit.highlights.contains_key("title")));
    let suggestions = provider
        .suggest(
            &name,
            "app",
            &SuggestOptions {
                fields: Some(vec!["title".into()]),
                ..SuggestOptions::default()
            },
        )
        .await
        .unwrap();
    assert!(
        suggestions
            .iter()
            .any(|suggestion| suggestion.text == "Apple tart")
    );
    let found = provider
        .get_document(&name, "rust-apple")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(found["title"], "Apple tart");
    assert!(!found.contains_key("id"));
    provider.delete(&name, "rust-apple").await.unwrap();
    assert!(
        provider
            .get_document(&name, "rust-apple")
            .await
            .unwrap()
            .is_none()
    );
    provider.delete_index(&name).await.unwrap();
}

#[tokio::test]
#[ignore = "requires the isolated MEILISEARCH_URL and MEILISEARCH_API_KEY"]
async fn meilisearch_live_search_contract() {
    let registry = molecule_api::bond::Registry::default();
    let provider = Meilisearch::application_provider(&registry, Default::default())
        .await
        .unwrap();
    search_contract(provider.as_ref()).await;

    let name = format!("rust-{}", Uuid::new_v4().simple());
    provider
        .create_index(
            &name,
            Some(&IndexSchema {
                filterable_fields: vec!["catégorie".into()],
                ..IndexSchema::default()
            }),
        )
        .await
        .unwrap();
    let failed = provider
        .bulk_index(
            &name,
            &[IndexDocument {
                id: "rust-id with spaces".into(),
                document: document("Apple tart", "rust-dessert", 1),
            }],
        )
        .await
        .unwrap();
    assert_eq!((failed.indexed, failed.failed), (0, 1));
    assert_eq!(
        failed.errors["rust-id with spaces"],
        "Meilisearch bulkIndex failed (invalid_document_id)"
    );
    let literal = r#"rust-one,,rust-"two\printed""#;
    let title = "Apple <em>rust</em> & pear";
    let document = Document::from_iter([
        ("catégorie".to_owned(), json!(literal)),
        ("title".to_owned(), json!(title)),
    ]);
    provider
        .index(&name, "rust-example", &document)
        .await
        .unwrap();
    let filter: SearchQuery = serde_json::from_value(json!({
        "text":"",
        "filters":{"catégorie":["rust-one",null,r#"rust-"two\printed""#]},
    }))
    .unwrap();
    let result = provider.search(&name, &filter).await.unwrap();
    assert_eq!(result.total, 1);
    assert_eq!(result.hits[0].id, "rust-example");
    let result = provider
        .search(
            &name,
            &SearchQuery {
                text: "apple".into(),
                highlight: true,
                ..SearchQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(result.hits[0].document["title"], title);
    assert_eq!(
        result.hits[0].highlights["title"],
        ["<em>Apple</em> &lt;em&gt;rust&lt;/em&gt; &amp; pear"]
    );
    provider.delete_index(&name).await.unwrap();
}

#[tokio::test]
#[ignore = "requires the isolated TYPESENSE_URL and TYPESENSE_API_KEY"]
async fn typesense_live_search_contract() {
    let registry = molecule_api::bond::Registry::default();
    let provider = Typesense::application_provider(&registry, Default::default())
        .await
        .unwrap();
    search_contract(provider.as_ref()).await;

    let name = format!("rust-{}", Uuid::new_v4().simple());
    let schema = IndexSchema {
        fields: BTreeMap::from([
            ("title".into(), FieldType::Text),
            ("rank".into(), FieldType::Number),
        ]),
        ..IndexSchema::default()
    };
    provider.create_index(&name, Some(&schema)).await.unwrap();
    provider.create_index(&name, Some(&schema)).await.unwrap();
    provider
        .index(
            &name,
            "rust-missing-title",
            &Document::from_iter([("rank".into(), json!(1))]),
        )
        .await
        .unwrap();
    let sparse = provider
        .get_document(&name, "rust-missing-title")
        .await
        .unwrap()
        .unwrap();
    assert!(!sparse.contains_key("title"));
    let results = provider
        .bulk_index(
            &name,
            &[
                IndexDocument {
                    id: "rust-good-row".into(),
                    document: Document::from_iter([
                        ("title".into(), json!("Rust item")),
                        ("rank".into(), json!(2)),
                    ]),
                },
                IndexDocument {
                    id: "rust-bad-row".into(),
                    document: Document::from_iter([
                        ("title".into(), json!("Rust bad")),
                        ("rank".into(), json!("rust-not-a-number")),
                    ]),
                },
            ],
        )
        .await
        .unwrap();
    assert_eq!((results.indexed, results.failed), (1, 1));
    assert!(results.errors.contains_key("rust-bad-row"));
    assert!(
        provider
            .get_document(&name, "rust-good-row")
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        provider
            .get_document(&name, "rust-bad-row")
            .await
            .unwrap()
            .is_none()
    );
    provider.delete_index(&name).await.unwrap();
}
