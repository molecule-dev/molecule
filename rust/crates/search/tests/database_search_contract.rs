use std::{
    collections::BTreeSet,
    ffi::OsStr,
    future::Future,
    io::Write,
    path::Path,
    pin::Pin,
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, BondFailures, Event, PageView, User},
    bond::{Configure, Registry},
    database::{
        Cell, Connection, DATABASE, Database, DatabaseError, DatabaseFuture, ErrorKind, Parameter,
        QueryResult, SqlDialect, Transaction,
    },
    search::{
        Document, FilterValue, IndexDocument, IndexSchema, SearchClient, SearchClientError,
        SearchError, SearchProvider, SearchQuery, SuggestOptions,
    },
};
use molecule_api_search::database::{DatabaseSearch, PostgresSearchOptions};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite, SqliteSettings};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_search_contract() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let registry = Registry::default();
    assert!(matches!(
        DatabaseSearch::sqlite_from_registry(&registry),
        Err(SearchError::InvalidConfiguration)
    ));
    registry.register(DATABASE, Arc::new(database)).unwrap();
    let provider = DatabaseSearch::sqlite_from_registry(&registry).unwrap();
    contract(Arc::new(provider), "rust-search-sqlite").await;
}

#[tokio::test]
async fn sqlite_search_coalesces_index_creation_and_retries_after_failures() {
    let database = Arc::new(CountedSqlite {
        pool: Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
        attempts: AtomicUsize::new(0),
    });
    let search = DatabaseSearch::sqlite(database.clone());
    let index = "rust-search-create-cache";
    assert_eq!(
        search.create_index(index, None).await,
        Err(SearchError::Unavailable)
    );

    let other = search.clone();
    let (first, second) = tokio::join!(
        search.create_index(index, None),
        other.create_index(index, None)
    );
    first.unwrap();
    second.unwrap();
    assert_eq!(database.attempts.load(Ordering::Relaxed), 2);

    search.delete_index(index).await.unwrap();
    other.create_index(index, None).await.unwrap();
    assert_eq!(database.attempts.load(Ordering::Relaxed), 4);
    assert!(
        other
            .get_document(index, "rust-absent")
            .await
            .unwrap()
            .is_none()
    );
}

struct CountedSqlite {
    pool: Sqlite,
    attempts: AtomicUsize,
}

impl Database for CountedSqlite {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Sqlite
    }

    fn query<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        self.pool.query(text, parameters)
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        self.pool.connect()
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        if self.attempts.fetch_add(1, Ordering::Relaxed) == 0 {
            return Box::pin(async { Err(DatabaseError::new(ErrorKind::Connection, None, None)) });
        }
        self.pool.begin()
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Database::close(&self.pool)
    }
}

#[tokio::test]
async fn sqlite_search_reports_operation_failures_without_index_or_document_data() {
    let registry = Arc::new(Registry::default());
    let (sender, mut events) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(CapturedSearchFailures(sender)));
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let conflicting = "rust-unpublished-ddl-index";
    let encoded = conflicting
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    database
        .query(
            &format!("CREATE VIEW molecule_search_docs_{encoded} AS SELECT 1"),
            &[],
        )
        .await
        .unwrap();
    let provider = DatabaseSearch::sqlite(Arc::new(database))
        .with_sqlite_failure_tracking(Arc::new(BondFailures::attached(&registry)));
    let index = "rust-unpublished-index";
    let id = "rust-unpublished-document";
    let document = object(json!({"title":"rust-unpublished-content"}));
    assert!(provider.create_index(conflicting, None).await.is_err());
    assert!(provider.delete_index(conflicting).await.is_err());
    assert!(provider.index(index, id, &document).await.is_err());
    let batch = [IndexDocument {
        id: id.to_owned(),
        document,
    }];
    assert_eq!(provider.bulk_index(index, &batch).await.unwrap().failed, 1);
    assert!(
        provider
            .search(index, &SearchQuery::default())
            .await
            .is_err()
    );
    assert!(
        provider
            .suggest(index, "unpublished", &SuggestOptions::default())
            .await
            .is_err()
    );
    assert!(provider.get_document(index, id).await.is_err());
    assert!(provider.delete(index, id).await.is_err());
    assert!(provider.bulk_delete(index, &[id.to_owned()]).await.is_err());

    let expected = BTreeSet::from([
        "createIndex",
        "deleteIndex",
        "index",
        "bulkIndex",
        "search",
        "suggest",
        "getDocument",
        "delete",
        "bulkDelete",
    ]);
    let mut observed = BTreeSet::new();
    for _ in &expected {
        let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.name, "bond.failure");
        let fields = event.properties.unwrap();
        assert_eq!(fields.len(), 3);
        assert_eq!(fields["bond"], "search-sqlite");
        let operation = fields["operation"].as_str().unwrap();
        assert_eq!(fields["errorName"], "SqliteSearchFailed");
        observed.insert(operation.to_owned());
    }
    assert_eq!(observed, expected.into_iter().map(str::to_owned).collect());
}

struct CapturedSearchFailures(mpsc::UnboundedSender<Event>);

#[async_trait]
impl Analytics for CapturedSearchFailures {
    async fn identify(&self, _user: User) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.0.send(event).unwrap();
        Ok(())
    }

    async fn page(&self, _page: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }
}

#[tokio::test]
#[ignore = "requires the exact published SQLite search and database providers"]
async fn sqlite_search_shares_fts_and_numeric_queries_with_the_published_provider() {
    let fixture = std::env::var_os("MOLECULE_TEST_SEARCH_SQLITE_PACKAGE_DIR").unwrap();
    let directory = tempfile::Builder::new()
        .prefix("rust-search-")
        .tempdir()
        .unwrap();
    let file = directory.path().join("rust-search-reference.sqlite3");
    let index = "rust-index-reference";
    published_sqlite_search(&fixture, &file, index, "seed", None);

    let pool = Arc::new(
        Sqlite::open_path(&file, SqliteSettings::default(), FailureReporter::default())
            .await
            .unwrap(),
    );
    let search = DatabaseSearch::sqlite(pool.clone());
    assert!(
        search
            .get_document(index, "rust-node")
            .await
            .unwrap()
            .is_some()
    );
    search
        .index(
            index,
            "rust-native",
            &object(json!({"title":"Rust apples","popularity":5.0,"active":true,"group":"5","optional":"null"})),
        )
        .await
        .unwrap();

    for (suffix, schema) in [
        ("default-fields", json!({"fields":{"title":"text"}})),
        ("empty-fields", json!({"searchableFields":[]})),
    ] {
        let name = format!("{index}-{suffix}");
        let schema: IndexSchema = serde_json::from_value(schema).unwrap();
        search.create_index(&name, Some(&schema)).await.unwrap();
        search
            .index(
                &name,
                "rust-schema",
                &object(json!({"title":"Rust schema"})),
            )
            .await
            .unwrap();
    }
    search
        .index(
            index,
            "rust-string-number",
            &object(json!({"title":"Rust label","popularity":"5","active":false,"group":"null"})),
        )
        .await
        .unwrap();

    let numeric: SearchQuery =
        serde_json::from_value(json!({"text":"", "filters":{"popularity":5},"facets":["active"]}))
            .unwrap();
    let prefix: SearchQuery =
        serde_json::from_value(json!({"text":"rust appl","highlight":true,"facets":["active"]}))
            .unwrap();
    let stable = |mut result: Value| {
        assert!(
            result
                .as_object_mut()
                .unwrap()
                .remove("processingTimeMs")
                .unwrap()
                .is_number()
        );
        result
    };
    let numeric = search.search(index, &numeric).await.unwrap();
    assert_eq!(numeric.total, 2);
    let blank = search
        .search(
            index,
            &SearchQuery {
                text: "\u{feff}".into(),
                ..SearchQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(blank.total, 3);
    let mixed_query: SearchQuery =
        serde_json::from_value(json!({"facets":["group","optional","popularity"]})).unwrap();
    let mixed = search.search(index, &mixed_query).await.unwrap();
    let facets = mixed.facets.as_ref().unwrap();
    assert_eq!(
        json!(facets["group"]),
        json!([{"value":"5","count":2},{"value":"null","count":1}])
    );
    assert_eq!(
        json!(facets["optional"]),
        json!([{"value":"null","count":1}])
    );
    let mut searchable_fields = Vec::new();
    let schema_query = SearchQuery {
        text: "rust sche".into(),
        ..SearchQuery::default()
    };
    for suffix in ["default-fields", "empty-fields"] {
        searchable_fields.push(stable(json!(
            search
                .search(&format!("{index}-{suffix}"), &schema_query)
                .await
                .unwrap()
        )));
    }
    assert_eq!(searchable_fields[0]["total"], 1);
    assert_eq!(searchable_fields[1]["total"], 0);
    let long_index = format!("rust-{}", "long".repeat(40));
    search.create_index(&long_index, None).await.unwrap();
    search
        .index(
            &long_index,
            "rust-long-index",
            &object(json!({"title":"Rust long index"})),
        )
        .await
        .unwrap();
    let wide_page = SearchQuery {
        per_page: 2_500,
        ..SearchQuery::default()
    };
    let large_input = SearchQuery {
        text: "a".repeat(5_000),
        ..SearchQuery::default()
    };
    let mut preferred_fields: Vec<_> = (0..40).map(|number| format!("missing_{number}")).collect();
    preferred_fields.push("title".into());
    let suggestions = SuggestOptions {
        limit: 2_500,
        fields: Some(preferred_fields),
        ..SuggestOptions::default()
    };
    let write_index = format!("{index}-write");
    let batch: Vec<IndexDocument> = serde_json::from_value(json!([
        {"id":"rust-accepted","document":{"title":"First"}},
        {"id":"rust-rejected","document":{"title":"Rejected"}},
        {"id":"","document":{"title":"Empty legacy ID"}},
        {"id":"rust-accepted","document":{"title":"Last"}},
    ]))
    .unwrap();
    let bulk = search.bulk_index(&write_index, &batch).await.unwrap();
    assert_eq!((bulk.indexed, bulk.failed), (3, 1));
    assert_eq!(
        bulk.errors["rust-rejected"],
        "SQLite rejected the document."
    );
    let native = json!({
        "numeric": stable(json!(numeric)),
        "blank": stable(json!(blank)),
        "mixedFacets": stable(json!(mixed)),
        "prefix": stable(json!(search.search(index, &prefix).await.unwrap())),
        "suggestions": search.suggest(index, "rust appl", &SuggestOptions {fields:Some(vec!["title".into()]),..SuggestOptions::default()}).await.unwrap(),
        "zeroSuggestions": search.suggest(index, "rust appl", &serde_json::from_value(json!({"limit":0})).unwrap()).await.unwrap(),
        "noSuggestionFields": search.suggest(index, "rust appl", &serde_json::from_value(json!({"fields":[]})).unwrap()).await.unwrap(),
        "searchableFields": searchable_fields,
        "widePage": stable(json!(search.search(index, &wide_page).await.unwrap())),
        "largeInput": stable(json!(search.search(index, &large_input).await.unwrap())),
        "longIndex": stable(json!(search.search(&long_index, &SearchQuery::default()).await.unwrap())),
        "preferredFields": search.suggest(index, "rust appl", &suggestions).await.unwrap(),
        "bulk": bulk,
        "emptyId": search.get_document(&write_index, "").await.unwrap(),
        "accepted": search.get_document(&write_index, "rust-accepted").await.unwrap(),
        "rejected": search.get_document(&write_index, "rust-rejected").await.unwrap(),
        "fromRust": search.get_document(index, "rust-native").await.unwrap(),
    });
    published_sqlite_search(&fixture, &file, index, "compare", Some(&native));
    assert_eq!(
        search
            .search(index, &SearchQuery::default())
            .await
            .unwrap()
            .total,
        1
    );
    assert!(
        search
            .suggest(index, "rust appl", &SuggestOptions::default())
            .await
            .unwrap()
            .is_empty()
    );

    let replacement_schema: IndexSchema =
        serde_json::from_value(json!({"searchableFields":["summary"]})).unwrap();
    let query = |text: &str| SearchQuery {
        text: text.into(),
        ..SearchQuery::default()
    };
    search
        .create_index(index, Some(&replacement_schema))
        .await
        .unwrap();
    assert_eq!(
        search.search(index, &query("label")).await.unwrap().total,
        1
    );
    for _ in 0..2 {
        search.delete(index, "rust-string-number").await.unwrap();
    }
    assert_eq!(
        search.search(index, &query("label")).await.unwrap().total,
        0
    );
    for _ in 0..2 {
        search.delete_index(index).await.unwrap();
    }
    search
        .create_index(index, Some(&replacement_schema))
        .await
        .unwrap();
    search
        .index(
            index,
            "rust-native-new",
            &object(json!({"title":"Fir","summary":"Orchid"})),
        )
        .await
        .unwrap();
    let indexed = search.search(index, &query("orchid")).await.unwrap();
    let excluded = search.search(index, &query("fir")).await.unwrap();
    assert_eq!((indexed.total, excluded.total), (1, 0));
    let lifecycle = json!({
        "indexed": stable(json!(indexed)),
        "excluded": stable(json!(excluded)),
        "deleted": search.get_document(index, "rust-string-number").await.unwrap(),
    });
    published_sqlite_search(&fixture, &file, index, "lifecycle", Some(&lifecycle));

    let node_index = format!("{index}-node-lifecycle");
    let node_indexed = search.search(&node_index, &query("aster")).await.unwrap();
    assert_eq!(node_indexed.total, 1);
    assert_eq!(node_indexed.hits[0].id, "rust-node-new");
    for excluded in ["larch", "willow"] {
        assert_eq!(
            search
                .search(&node_index, &query(excluded))
                .await
                .unwrap()
                .total,
            0
        );
    }
    pool.close().await;
}

fn published_sqlite_search(
    fixture: &OsStr,
    file: &Path,
    index: &str,
    phase: &str,
    native: Option<&Value>,
) {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/sqlite-search-reference.mjs");
    let mut child = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(script)
        .arg(fixture)
        .arg(file)
        .args([index, phase])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    if let Some(native) = native {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(native).unwrap())
            .unwrap();
    }
    assert!(
        child.wait().unwrap().success(),
        "published SQLite search fixture failed in {phase}"
    );
}

#[tokio::test]
async fn sqlite_bulk_writes_keep_documents_and_full_text_entries_in_one_transaction() {
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let provider = DatabaseSearch::sqlite(Arc::clone(&database));
    let index = "rust-search-bulk-operations";
    provider.create_index(index, None).await.unwrap();
    let tables = database.query("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'molecule_search_docs_%'", &[]).await.unwrap();
    let Some(Cell::Text(table)) = tables.rows[0].get("name") else {
        panic!("missing SQLite search table");
    };
    database
        .query(
            &format!(
                r#"CREATE TRIGGER rust_reject_search_fixture BEFORE INSERT ON "{table}"
        WHEN NEW.id='rust-rejected' BEGIN SELECT RAISE(ABORT, 'rejected fixture'); END"#
            ),
            &[],
        )
        .await
        .unwrap();
    let row = |id: &str, title: &str| IndexDocument {
        id: id.to_owned(),
        document: object(json!({"title": title})),
    };
    let output = provider
        .bulk_index(
            index,
            &[
                row("rust-first", "Rust initial"),
                row("rust-rejected", "Invalid row"),
                row("rust-first", "Rust fennel"),
                row("rust-second", "Rust celery"),
            ],
        )
        .await
        .unwrap();
    assert_eq!((output.indexed, output.failed), (3, 1));
    assert_eq!(
        output.errors["rust-rejected"],
        "SQLite rejected the document."
    );
    assert_eq!(
        provider.get_document(index, "rust-first").await.unwrap(),
        Some(object(json!({"title":"Rust fennel"})))
    );

    for sql in [
        "CREATE TABLE rust_parent_index_fixture (id INTEGER PRIMARY KEY)".to_owned(),
        "CREATE TABLE rust_deferred_index_fixture (parent INTEGER REFERENCES rust_parent_index_fixture(id) DEFERRABLE INITIALLY DEFERRED)".to_owned(),
        format!(r#"CREATE TRIGGER rust_force_search_batch_rollback AFTER INSERT ON "{table}"
            WHEN NEW.id='rust-rollback' BEGIN INSERT INTO rust_deferred_index_fixture VALUES (42); END"#),
    ] {
        database.query(&sql, &[]).await.unwrap();
    }
    let failed = provider
        .bulk_index(
            index,
            &[
                row("rust-revert", "Rust arugula"),
                row("rust-rollback", "Rust spinach"),
            ],
        )
        .await;
    assert!(matches!(failed, Err(SearchError::FailedTask)));
    for id in ["rust-revert", "rust-rollback"] {
        assert!(provider.get_document(index, id).await.unwrap().is_none());
    }
    let search = SearchQuery {
        text: "rust".to_owned(),
        ..SearchQuery::default()
    };
    assert_eq!(provider.search(index, &search).await.unwrap().total, 2);

    provider
        .bulk_delete(
            index,
            &[
                "rust-first".to_owned(),
                "rust-unknown".to_owned(),
                "rust-first".to_owned(),
            ],
        )
        .await
        .unwrap();
    assert!(
        provider
            .get_document(index, "rust-first")
            .await
            .unwrap()
            .is_none()
    );
    let remaining = provider.search(index, &search).await.unwrap();
    assert_eq!(remaining.total, 1);
    assert_eq!(remaining.hits[0].id, "rust-second");
}

#[tokio::test]
async fn sqlite_search_can_share_and_roll_back_the_callers_transaction() {
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let pooled = DatabaseSearch::sqlite(Arc::clone(&database));
    let established = "rust-search-transaction-existing";
    let transient = "rust-search-transaction-new";
    pooled.create_index(established, None).await.unwrap();
    pooled
        .index(established, "rust-keep", &object(json!({"title":"mint"})))
        .await
        .unwrap();

    let mut transaction = database.begin().await.unwrap();
    {
        let search = DatabaseSearch::sqlite_in_transaction(transaction.as_mut()).unwrap();
        search.create_index(transient, None).await.unwrap();
        let report = search
            .bulk_index(
                transient,
                &[IndexDocument {
                    id: "rust-new".to_owned(),
                    document: object(json!({"title":"coriander"})),
                }],
            )
            .await
            .unwrap();
        assert_eq!((report.indexed, report.failed), (1, 0));
        let query = SearchQuery {
            text: "cori".to_owned(),
            ..SearchQuery::default()
        };
        assert_eq!(search.search(transient, &query).await.unwrap().total, 1);
        assert_eq!(
            search
                .suggest(transient, "cori", &SuggestOptions::default())
                .await
                .unwrap()[0]
                .text,
            "coriander"
        );
        search
            .bulk_delete(established, &["rust-keep".to_owned()])
            .await
            .unwrap();
        assert!(
            search
                .get_document(established, "rust-keep")
                .await
                .unwrap()
                .is_none()
        );
    }
    transaction.rollback().await.unwrap();

    assert!(
        pooled
            .get_document(established, "rust-keep")
            .await
            .unwrap()
            .is_some()
    );
    pooled.create_index(transient, None).await.unwrap();
    assert!(
        pooled
            .get_document(transient, "rust-new")
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn sqlite_search_keeps_combining_marks_and_private_use_letters_in_prefixes() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let provider = DatabaseSearch::sqlite(database);
    let index = "rust-search-unicode";
    provider.create_index(index, None).await.unwrap();
    let document = object(json!({"title":"cafe with \u{e000}marker"}));
    provider
        .index(index, "rust-matching", &document)
        .await
        .unwrap();
    provider
        .index(index, "rust-other", &object(json!({"title":"marker"})))
        .await
        .unwrap();
    for term in ["caf\u{301}e", "\u{e000}mar"] {
        let query = SearchQuery {
            text: term.to_owned(),
            ..SearchQuery::default()
        };
        let results = provider.search(index, &query).await.unwrap();
        assert_eq!(results.total, 1, "search term {term:?}");
        assert_eq!(results.hits[0].id, "rust-matching");
        let suggestions = provider
            .suggest(index, term, &SuggestOptions::default())
            .await
            .unwrap();
        assert_eq!(suggestions.len(), 1, "suggestion term {term:?}");
        assert_eq!(suggestions[0].text, document["title"].as_str().unwrap());
    }
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_search_contract() {
    let database = postgres_database().await;
    let registry = Registry::default();
    assert!(matches!(
        DatabaseSearch::postgres_from_registry(&registry, PostgresSearchOptions::default()),
        Err(SearchError::InvalidConfiguration)
    ));
    registry.register(DATABASE, database).unwrap();
    assert!(matches!(
        DatabaseSearch::sqlite_from_registry(&registry),
        Err(SearchError::InvalidConfiguration)
    ));
    let provider =
        DatabaseSearch::postgres_from_registry(&registry, PostgresSearchOptions::default())
            .unwrap();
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

#[tokio::test]
#[ignore = "requires the published search package and a disposable local PostgreSQL database"]
async fn searches_existing_indexes_with_the_published_pg_provider() {
    let fixture = std::env::var_os("MOLECULE_TEST_SEARCH_POSTGRES_PACKAGE_DIR").unwrap();
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    let unique = Uuid::new_v4().simple().to_string();
    let prefix = format!("rust_search_{}_", &unique[..12]);
    published_postgres_search(&fixture, &address, &prefix, "seed", None);
    let database = postgres_database().await;
    let search = DatabaseSearch::postgres(
        database.clone(),
        PostgresSearchOptions {
            table_prefix: prefix.clone(),
            ..PostgresSearchOptions::default()
        },
    )
    .unwrap();
    let index = "rust-cross-runtime";
    assert_eq!(
        search
            .get_document(index, "rust-published")
            .await
            .unwrap()
            .unwrap()["title"],
        "Published search's edge-case"
    );
    search.create_index(index, None).await.unwrap();
    search
        .index(
            index,
            "rust-native",
            &object(json!({
            "title":"Native search's edge-case", "rank":2, "observedAt":"2024-12-31T23:00:00Z",
                    "visible":"5", "active":false, "nullable":"null"
                })),
        )
        .await
        .unwrap();

    let mut wire = serde_json::Map::new();
    for (case, query) in [
        (
            "ranks",
            json!({"filters":{"visible":5},"sort":[{"field":"rank","direction":"asc"}],"facets":["visible","nullable"]}),
        ),
        (
            "dates",
            json!({"sort":[{"field":"observedAt","direction":"asc"}]}),
        ),
        (
            "active",
            json!({"filters":{"active":false},"sort":[{"field":"active","direction":"asc"}]}),
        ),
        ("nullFilter", json!({"filters":{"nullable":null}})),
        (
            "highlight",
            json!({"text":"search's\u{feff}edge-case","highlight":true}),
        ),
        ("punctuation", json!({"text":"( & )"})),
        ("widePage", json!({"perPage":2500})),
        ("longInput", json!({"text":"a".repeat(5000)})),
    ] {
        let query: SearchQuery = serde_json::from_value(query).unwrap();
        let result = search.search(index, &query).await.unwrap();
        if case == "highlight" {
            assert_eq!(result.total, 2);
            assert!(
                result
                    .hits
                    .iter()
                    .all(|hit| hit.score > 0.0 && hit.highlights.contains_key("_content"))
            );
        }
        let mut response = serde_json::to_value(result).unwrap();
        response.as_object_mut().unwrap().remove("processingTimeMs");
        wire.insert(case.to_owned(), response);
    }
    wire.insert(
        "fromRust".into(),
        json!(search.get_document(index, "rust-native").await.unwrap()),
    );
    let operations = "rust-operations";
    search.create_index(operations, None).await.unwrap();
    database
        .query(
            &format!("ALTER TABLE \"{prefix}rust_operations\" ADD CHECK (id <> 'rust-rejected')"),
            &[],
        )
        .await
        .unwrap();
    let rows = [
        ("rust-label", json!({"id":"rust-original-id", "longTitle":"Rust pear long title", "z":"Rust pear short label"})),
        ("rust-numeric-label", json!({"10":"Rust pear ten", "2":"Rust pear two", "a":"Rust pear alphabetic"})),
        ("rust-array", json!({"keywords":["Rust pear"], "rank":1})),
        ("rust-updated", json!({"title":"Rust first version"})),
        ("rust-rejected", json!({"title":"Rust disallowed row"})),
        ("rust-updated", json!({"title":"Rust last version"})),
        ("", json!({"title":"Rust legacy empty identifier"})),
    ].map(|(id, value)| IndexDocument { id:id.to_owned(), document:object(value) });
    let bulk = search.bulk_index(operations, &rows).await.unwrap();
    assert_eq!((bulk.indexed, bulk.failed), (6, 1));
    let bulk = json!({"indexed":bulk.indexed,"failed":bulk.failed,"errors":bulk.errors.keys().collect::<Vec<_>>()});
    let suggestions = search
        .suggest(operations, "pear", &SuggestOptions::default())
        .await
        .unwrap();
    assert_eq!(suggestions.len(), 3);
    let labels = suggestions
        .iter()
        .map(|item| item.text.as_str())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        labels,
        BTreeSet::from(["", "Rust pear short label", "Rust pear two"])
    );
    let preferred = search
        .suggest(
            operations,
            "pear",
            &SuggestOptions {
                fields: Some(vec!["longTitle".into()]),
                ..SuggestOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(preferred.len(), 1);
    assert_eq!(preferred[0].text, "Rust pear long title");
    wire.insert("bulk".into(), bulk);
    wire.insert("suggestions".into(), json!(suggestions));
    wire.insert(
        "noSuggestions".into(),
        json!(
            search
                .suggest(operations, "\u{feff}", &SuggestOptions::default())
                .await
                .unwrap()
        ),
    );
    wire.insert(
        "legacyId".into(),
        json!(search.get_document(operations, "").await.unwrap()),
    );
    wire.insert(
        "lastUpdate".into(),
        json!(
            search
                .get_document(operations, "rust-updated")
                .await
                .unwrap()
        ),
    );
    search.delete(operations, "rust-array").await.unwrap();
    wire.insert(
        "deletedByRust".into(),
        json!(search.get_document(operations, "rust-array").await.unwrap()),
    );
    published_postgres_search(
        &fixture,
        &address,
        &prefix,
        "compare",
        Some(&Value::Object(wire)),
    );
    assert!(search.get_document(index, "rust-published").await.is_err());
    assert!(
        search
            .get_document(operations, "rust-updated")
            .await
            .unwrap()
            .is_none()
    );
    search.delete_index(operations).await.unwrap();
    database
        .query(
            &format!("DROP TABLE IF EXISTS \"{prefix}schema_meta\""),
            &[],
        )
        .await
        .unwrap();
}

fn published_postgres_search(
    fixture: &OsStr,
    address: &str,
    prefix: &str,
    phase: &str,
    payload: Option<&Value>,
) {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/postgres-search-reference.mjs");
    let mut child = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("DATABASE_URL", address)
        .arg(script)
        .arg(fixture)
        .args([prefix, phase])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    if let Some(value) = payload {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(value).unwrap())
            .unwrap();
    }
    assert!(
        child.wait().unwrap().success(),
        "published PostgreSQL search fixture failed in {phase}"
    );
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_index_schema_changes_use_the_published_advisory_lock() {
    let database = postgres_database().await;
    let unique = Uuid::new_v4().simple().to_string();
    let prefix = format!("rust_search_{}_", &unique[..12]);
    let metadata = format!("{prefix}schema_meta");
    let provider = DatabaseSearch::postgres(
        database.clone(),
        PostgresSearchOptions {
            table_prefix: prefix,
            ..PostgresSearchOptions::default()
        },
    )
    .unwrap();
    let index = "rust-locked";

    for create in [true, false] {
        let mut holder = database.begin().await.unwrap();
        holder
            .query(
                "SELECT 1 FROM pg_advisory_xact_lock(hashtext(current_schema()), hashtext($1))",
                &[Parameter::Text(&metadata)],
            )
            .await
            .unwrap();
        let worker = provider.clone();
        let operation = tokio::spawn(async move {
            if create {
                worker.create_index(index, None).await
            } else {
                worker.delete_index(index).await
            }
        });
        let wait = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let row = database.query(
                    "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted \
                    AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) \
                    AND classid=hashtext(current_schema())::oid AND objid=hashtext($1)::oid AND objsubid=2) AS waiting",
                    &[Parameter::Text(&metadata)],
                ).await.unwrap();
                if matches!(row.rows.first().and_then(|row| row.get("waiting")), Some(Cell::Boolean(true))) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await;
        holder.rollback().await.unwrap();
        assert!(
            wait.is_ok(),
            "index operation did not wait for the published lock"
        );
        tokio::time::timeout(Duration::from_secs(3), operation)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
    assert!(provider.get_document(index, "rust-absent").await.is_err());
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_preserves_legacy_metadata_and_optional_text_index() {
    let database = postgres_database().await;
    let nonce = Uuid::new_v4().simple().to_string();
    let prefix = format!("rust_{}_", &nonce[..12]);
    let table = format!("{prefix}catalogue");
    let meta = format!("{prefix}schema_meta");
    let index = "catalogue";
    let provider = DatabaseSearch::postgres(
        database.clone(),
        PostgresSearchOptions {
            table_prefix: prefix,
            gin_index: false,
            ..PostgresSearchOptions::default()
        },
    )
    .unwrap();
    let outcome = {
        let database = database.clone();
        let provider = provider.clone();
        let table = table.clone();
        let meta = meta.clone();
        tokio::spawn(async move {
            for statement in [
                format!("CREATE TABLE {table} (id TEXT PRIMARY KEY, document JSONB NOT NULL, search_vector TSVECTOR)"),
                format!("CREATE TABLE {meta} (table_name TEXT PRIMARY KEY, fields JSONB NOT NULL)"),
                format!(r#"INSERT INTO {meta} VALUES ('{table}', '{{"price":"number"}}')"#),
                format!(r#"INSERT INTO {table} VALUES ('rust-ten', '{{"price":10}}', NULL), ('rust-two', '{{"price":2}}', NULL)"#),
            ] {
                database.query(&statement, &[]).await.unwrap();
            }

            provider.create_index(index, Some(&IndexSchema::default())).await.unwrap();
            let result = database.query(
                &format!("SELECT count(*)::bigint AS total FROM pg_indexes WHERE schemaname = current_schema() AND tablename = '{table}' AND indexdef LIKE '%USING gin%'"),
                &[],
            ).await.unwrap();
            assert_eq!(result.rows[0].get("total"), Some(&Cell::Integer(1)));
            let query = serde_json::from_value(json!({"text":"", "sort":[{"field":"price", "direction":"asc"}]})).unwrap();
            let result = provider.search(index, &query).await.unwrap();
            assert_eq!(result.hits.iter().map(|hit| hit.id.as_str()).collect::<Vec<_>>(), ["rust-two", "rust-ten"]);

            provider.index(index, "rust-two", &object(json!({"price":2,"title":"Rust turnip"}))).await.unwrap();
            let query = serde_json::from_value(json!({"text":"turnip", "highlight":true})).unwrap();
            let result = provider.search(index, &query).await.unwrap();
            assert_eq!(result.hits[0].highlights["_content"], ["Rust <em>turnip</em>"]);
            provider.delete_index(index).await.unwrap();
            let remaining = database.query(&format!("SELECT count(*)::bigint AS total FROM {meta}"), &[]).await.unwrap();
            assert_eq!(remaining.rows[0].get("total"), Some(&Cell::Integer(0)));
        }).await
    };
    provider.delete_index(index).await.unwrap();
    database
        .query(&format!("DROP TABLE IF EXISTS {meta}"), &[])
        .await
        .unwrap();
    outcome.unwrap();
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_bulk_upserts_once_and_retries_failed_batches_in_order() {
    let database = postgres_database().await;
    let nonce = Uuid::new_v4().simple().to_string();
    let prefix = format!("rust_{}_", &nonce[..12]);
    let index = "catalogue";
    let table = format!("{prefix}{index}");
    let counts = format!("{prefix}batch_counts");
    let record = format!("{prefix}record_batch");
    let provider = DatabaseSearch::postgres(
        database.clone(),
        PostgresSearchOptions {
            language: "pg_catalog.simple".into(),
            table_prefix: prefix,
            ..PostgresSearchOptions::default()
        },
    )
    .unwrap();
    let outcome = {
        let (database, provider) = (database.clone(), provider.clone());
        let (counts, record) = (counts.clone(), record.clone());
        tokio::spawn(async move {
            provider.create_index(index, None).await.unwrap();
            for statement in [
                format!("CREATE TABLE {counts} (rows BIGINT NOT NULL)"),
                format!("CREATE FUNCTION {record}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO {counts} SELECT count(*) FROM inserted; RETURN NULL; END; $$"),
                format!("CREATE TRIGGER observe_batch AFTER INSERT ON {table} REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION {record}()"),
                format!("ALTER TABLE {table} ADD CHECK (id <> 'rust-rejected')"),
            ] {
                database.query(&statement, &[]).await.unwrap();
            }
            let document = |id: &str, title: &str| IndexDocument {
                id: id.into(),
                document: object(json!({"title": title})),
            };
            let result = provider.bulk_index(index, &[
                document("rust-one", "Rust radish"),
                document("rust-two", "Rust carrots"),
            ]).await.unwrap();
            assert_eq!((result.indexed, result.failed), (2, 0));
            let batches = database.query(&format!("SELECT rows FROM {counts}"), &[]).await.unwrap();
            assert_eq!(batches.rows.len(), 1);
            assert_eq!(batches.rows[0].get("rows"), Some(&Cell::Integer(2)));
            let query = SearchQuery { text: "radish".into(), ..SearchQuery::default() };
            assert_eq!(provider.search(index, &query).await.unwrap().hits[0].id, "rust-one");

            let result = provider.bulk_index(index, &[
                document("rust-one", "First update"),
                document("rust-rejected", "Rejected row"),
                document("rust-one", "Last update"),
            ]).await.unwrap();
            assert_eq!((result.indexed, result.failed), (2, 1));
            assert!(result.errors.contains_key("rust-rejected"));
            assert_eq!(provider.get_document(index, "rust-one").await.unwrap(), Some(object(json!({"title":"Last update"}))));
            assert!(provider.get_document(index, "rust-rejected").await.unwrap().is_none());
        }).await
    };
    provider.delete_index(index).await.unwrap();
    for statement in [
        format!("DROP FUNCTION IF EXISTS {record}()"),
        format!("DROP TABLE IF EXISTS {counts}"),
    ] {
        database.query(&statement, &[]).await.unwrap();
    }
    outcome.unwrap();
}

async fn postgres_database() -> Arc<dyn Database> {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated search database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    )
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
            ],
        )
        .await
        .unwrap();
    assert_eq!((bulk.indexed, bulk.failed), (3, 0));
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
        fields: Some(vec!["missing".into(), "title".into()]),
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
