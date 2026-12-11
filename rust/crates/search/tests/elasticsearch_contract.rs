use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;

use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, Method, StatusCode, Uri},
};
use molecule_api::{
    bond::Registry,
    search::{
        Direction, Document, FieldType, IndexDocument, IndexSchema, SEARCH, SearchError,
        SearchProvider, SearchQuery, SortField, SuggestOptions,
    },
};
use molecule_api_search::{Elasticsearch, ElasticsearchAuth, ElasticsearchOptions};
use serde_json::{Value, json};

#[tokio::test]
async fn elasticsearch_index_protocol_scopes_mapping_crud_and_partial_bulk_outcomes() {
    let (provider, fixture) = fixture().await;
    let schema = IndexSchema {
        fields: [
            ("title".into(), FieldType::Text),
            ("scope".into(), FieldType::Keyword),
            ("rating".into(), FieldType::Number),
        ]
        .into(),
        filterable_fields: vec!["scope".into()],
        ..IndexSchema::default()
    };
    provider
        .create_index("records", Some(&schema))
        .await
        .unwrap();
    provider
        .create_index("records", Some(&schema))
        .await
        .unwrap();
    let bad = IndexSchema {
        filterable_fields: vec!["title".into()],
        ..schema
    };
    assert_eq!(
        provider.create_index("records", Some(&bad)).await,
        Err(SearchError::InvalidInput)
    );
    assert_eq!(
        provider.delete_index("*").await,
        Err(SearchError::InvalidInput)
    );
    assert_eq!(
        provider.delete_index("records,other").await,
        Err(SearchError::InvalidInput)
    );
    provider
        .index("records", "rust-input", &doc("Rust input"))
        .await
        .unwrap();
    assert_eq!(
        provider
            .get_document("records", "rust-input")
            .await
            .unwrap(),
        Some(doc("Rust document"))
    );
    assert!(
        provider
            .get_document("records", "rust-absent")
            .await
            .unwrap()
            .is_none()
    );

    let outcome = provider
        .bulk_index(
            "records",
            &[
                IndexDocument {
                    id: "rust-first".into(),
                    document: doc("first"),
                },
                IndexDocument {
                    id: "rust-second".into(),
                    document: doc("second"),
                },
            ],
        )
        .await
        .unwrap();
    assert_eq!((outcome.indexed, outcome.failed), (1, 1));
    assert_eq!(
        outcome.errors["rust-second"],
        "Elasticsearch rejected the document."
    );
    assert!(!format!("{outcome:?}").contains("rust-fixture-private"));
    provider.delete("records", "rust-input").await.unwrap();
    provider.delete_index("records").await.unwrap();

    let seen = fixture.seen.lock().unwrap();
    assert_eq!(seen.len(), 8);
    assert_eq!(seen[0].path, "/search/rust-suite-records");
    assert_eq!(seen[0].method, Method::PUT);
    assert_eq!(
        seen[0].body,
        json!({"mappings":{"properties":{"title":{"type":"text"},"scope":{"type":"keyword"},"rating":{"type":"double"}}}})
    );
    assert_eq!(seen[0].body, seen[1].body);
    assert_eq!(seen[2].query, "refresh=wait_for");
    assert_eq!(seen[5].body[0]["index"]["_index"], "rust-suite-records");
    assert_eq!(seen[5].body[2]["index"]["_id"], "rust-second");
    assert_eq!(seen[7].method, Method::DELETE);
}

#[tokio::test]
async fn elasticsearch_search_protocol_preserves_browse_facets_highlights_and_autocomplete() {
    let (provider, fixture) = fixture().await;
    let registry = Registry::default();
    registry.bond(SEARCH, Arc::new(provider));
    let provider = registry.require(SEARCH).unwrap();
    let query: SearchQuery = serde_json::from_value(json!({
        "text":"rust", "page":2, "perPage":5, "filters":{"scope":"rust-fixture"}, "facets":["scope"], "highlight":true,
    })).unwrap();
    let recommended = provider
        .search(
            "records",
            &SearchQuery {
                sort: vec![SortField {
                    field: "rating".into(),
                    direction: Direction::Desc,
                }],
                ..query
            },
        )
        .await
        .unwrap();
    assert_eq!(recommended.total, 17);
    assert_eq!(recommended.page.get(), 2);
    assert_eq!(recommended.hits[0].id, "rust-found");
    assert_eq!(
        recommended.hits[0].highlights["title"],
        ["<em>Rust</em> document"]
    );
    assert_eq!(recommended.facets.unwrap()["scope"][0].count, 17);

    let browse = provider
        .search(
            "records",
            &SearchQuery {
                text: "   ".into(),
                highlight: true,
                ..SearchQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(browse.total, 1);
    let suggestions = provider
        .suggest(
            "records",
            "ru",
            &SuggestOptions {
                limit: 2,
                fields: Some(vec!["title".into()]),
                fuzzy: true,
            },
        )
        .await
        .unwrap();
    assert_eq!(suggestions[0].text, "Rust first numeric field");
    assert_eq!(suggestions[0].score, 9.5);
    let prefix = provider
        .suggest("records", "rust", &SuggestOptions::default())
        .await
        .unwrap();
    assert_eq!(prefix[0].text, "Rust document");

    let seen = fixture.seen.lock().unwrap();
    assert_eq!(seen.len(), 5);
    assert_eq!(seen[0].body, seen[1].body);
    assert_eq!(
        seen[1].body["query"]["bool"]["filter"][0]["term"]["scope"]["value"],
        "rust-fixture"
    );
    assert_eq!(seen[1].body["sort"][0]["rating"]["order"], "desc");
    assert_eq!(seen[1].body["from"], 5);
    assert_eq!(seen[1].body["track_total_hits"], true);
    assert_eq!(seen[1].body["highlight"]["encoder"], "html");
    assert_eq!(
        seen[2].body["query"]["bool"]["must"][0],
        json!({"match_all":{}})
    );
    assert!(seen[2].body.get("highlight").is_none());
    assert_eq!(
        seen[3].body["query"]["multi_match"],
        json!({"query":"ru","fuzziness":"AUTO","fields":["title"]})
    );
    assert_eq!(
        seen[4].body["query"]["multi_match"]["type"],
        "phrase_prefix"
    );
}

#[tokio::test]
#[ignore = "requires the pinned published Elasticsearch provider and its Node client"]
async fn elasticsearch_published_provider_uses_the_same_search_and_index_protocol() {
    let (_, fixture) = fixture().await;
    let module = std::env::var_os("MOLECULE_TEST_ELASTICSEARCH_JS_MODULE").unwrap();
    let mut command = tokio::process::Command::new("node");
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/elasticsearch-reference.mjs"
        ))
        .arg(module)
        .arg(&fixture.url)
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(20), command.output())
        .await
        .expect("published Elasticsearch fixture timed out")
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let seen = fixture.seen.lock().unwrap();
    assert_eq!(seen.len(), 12);
    assert_eq!(seen[0].path, "/search/rust-suite-records");
    assert_eq!(seen[0].method, Method::PUT);
    assert_eq!(seen[0].body, seen[1].body);
    assert_eq!(seen[2].query, "refresh=wait_for");
    assert_eq!(seen[5].body[0]["index"]["_index"], "rust-suite-records");
    assert_eq!(seen[5].body[2]["index"]["_id"], "rust-second");
    assert_eq!(seen[6].body, seen[7].body);
    assert_eq!(seen[7].body["track_total_hits"], true);
    assert_eq!(seen[7].body["highlight"]["encoder"], "html");
    assert_eq!(seen[7].body["aggs"]["scope"]["terms"]["size"], 100);
    assert_eq!(
        seen[8].body["query"]["bool"]["must"][0],
        json!({"match_all":{}})
    );
    assert_eq!(seen[9].body["query"]["multi_match"]["fuzziness"], "AUTO");
    assert_eq!(seen[10].method, Method::DELETE);
    assert_eq!(seen[11].method, Method::DELETE);
}

struct Seen {
    method: Method,
    path: String,
    query: String,
    body: Value,
}

#[derive(Default)]
struct Fixture {
    url: String,
    seen: Mutex<Vec<Seen>>,
    index_creates: AtomicUsize,
    search_requests: AtomicUsize,
}

async fn fixture() -> (Elasticsearch, Arc<Fixture>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/search", listener.local_addr().unwrap());
    let fixture = Arc::new(Fixture {
        url: url.clone(),
        ..Fixture::default()
    });
    let app = Router::new().fallback(handle).with_state(fixture.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Elasticsearch::new(ElasticsearchOptions {
        url,
        index_prefix: Some("rust-suite".into()),
        auth: Some(ElasticsearchAuth::ApiKey("rust-fixture-key".into())),
        ..ElasticsearchOptions::default()
    })
    .unwrap();
    (provider, fixture)
}

async fn handle(
    State(state): State<Arc<Fixture>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> (StatusCode, [(&'static str, &'static str); 1], Json<Value>) {
    assert_eq!(headers["authorization"], "ApiKey rust-fixture-key");
    let payload: Value = if uri.path().ends_with("/_bulk") {
        assert_eq!(headers["content-type"], "application/x-ndjson");
        assert_eq!(body.last(), Some(&b'\n'));
        let lines = std::str::from_utf8(&body)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect::<Vec<_>>();
        Value::Array(lines)
    } else if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body).unwrap()
    };
    let path = uri.path();
    state.seen.lock().unwrap().push(Seen {
        method: method.clone(),
        path: path.to_owned(),
        query: uri.query().unwrap_or_default().into(),
        body: payload.clone(),
    });
    let (status, response) = if path.ends_with("/_bulk") {
        (
            StatusCode::OK,
            json!({"errors":true,"items":[{"index":{"status":201}},{"index":{"status":400,"error":{"type":"mapper_parsing_exception","reason":"rust-fixture-private"}}}]}),
        )
    } else if path.ends_with("/_search") {
        if state.search_requests.fetch_add(1, Ordering::Relaxed) == 0 {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                json!({"reason":"try again"}),
            )
        } else {
            let full = payload.get("aggs").is_some();
            let total = if full {
                json!({"value":17,"relation":"eq"})
            } else {
                1.into()
            };
            let document = if payload["query"]["multi_match"]["query"] == "ru" {
                json!({"10":"Rust later numeric field","2":"Rust first numeric field","title":"Rust document"})
            } else {
                json!(doc("Rust document"))
            };
            (
                StatusCode::OK,
                json!({
                    "hits":{"total":total,"hits":[{"_id":"rust-found","_score":9.5,"_source":document,"highlight":{"title":["<em>Rust</em> document"]}}]},
                    "aggregations":{"scope":{"buckets":[{"key":"rust-fixture","doc_count":17}]}}
                }),
            )
        }
    } else if method == Method::PUT
        && path.ends_with("/rust-suite-records")
        && state.index_creates.fetch_add(1, Ordering::Relaxed) > 0
    {
        (
            StatusCode::BAD_REQUEST,
            json!({"error":{"type":"resource_already_exists_exception"}}),
        )
    } else if path.ends_with("/rust-absent") {
        (StatusCode::NOT_FOUND, json!({"found":false}))
    } else if method == Method::GET {
        (StatusCode::OK, json!({"_source":doc("Rust document")}))
    } else {
        (StatusCode::OK, json!({"acknowledged":true}))
    };
    (
        status,
        [("x-elastic-product", "Elasticsearch")],
        Json(response),
    )
}

fn doc(title: &str) -> Document {
    [("title".into(), title.into())].into_iter().collect()
}
