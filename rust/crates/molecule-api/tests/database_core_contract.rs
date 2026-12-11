use std::{
    collections::BTreeMap,
    error::Error,
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use molecule_api::{
    bond::Registry,
    data_store::{
        DataStoreClient, FindManyOptions, OrderBy, OrderDirection, SqlDataStore, WhereCondition,
        WhereOperator, get_store, has_store, set_store,
    },
    database::{
        Cell, Connection, Database, DatabaseClient, DatabaseConfig, DatabaseError, DatabaseFuture,
        DatabaseSsl, ErrorKind, Parameter, PoolStats, QueryResult, SqlDialect, Transaction,
        get_pool, has_active_transaction, has_pool,
        migration::{
            MigrationFuture, MigrationOptions, MigrationPlan, MigrationSummary, Migrator,
            MigratorClient, get_migrator, has_migrator, run_migrations, set_migrator,
        },
        query_guards::{
            assert_find_many_options, assert_optional_where_conditions, assert_where_conditions,
        },
        query_in_context, set_pool,
        sql_compatibility::{
            SqlCompatibilityIssue, SqlCompatibilityIssueKind, SqlCompatibilityOptions, SqlFeature,
            SqlRequirement,
        },
        with_ambient_transaction, with_transaction,
    },
    i18n::{I18N, TranslateOptions, Translator, Values},
};
use serde_json::{from_value, json, to_value};

#[derive(Default)]
struct RecordingDb {
    interactive: bool,
    fail_rollback: bool,
    begins: AtomicUsize,
    commits: AtomicUsize,
    rollbacks: AtomicUsize,
    closed: AtomicUsize,
    queries: Mutex<Vec<String>>,
}

impl RecordingDb {
    fn interactive() -> Self {
        Self {
            interactive: true,
            ..Self::default()
        }
    }
}

struct RecordingTx {
    db: Arc<RecordingDb>,
}

impl Connection for RecordingTx {
    fn query<'a>(
        &'a mut self,
        text: &'a str,
        _parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        self.db.queries.lock().unwrap().push(format!("tx:{text}"));
        Box::pin(async { Ok(QueryResult::default()) })
    }
}

impl Transaction for RecordingTx {
    fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn Transaction + '_>> {
        let db = Arc::clone(&self.db);
        Box::pin(async move { Ok(Box::new(RecordingTx { db }) as Box<dyn Transaction>) })
    }

    fn commit<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        self.db.commits.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }

    fn rollback<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        self.db.rollbacks.fetch_add(1, Ordering::SeqCst);
        let fail = self.db.fail_rollback;
        Box::pin(async move {
            if fail {
                Err(DatabaseError::new(ErrorKind::Connection, None, None))
            } else {
                Ok(())
            }
        })
    }
}

struct RecordingConn(Arc<RecordingDb>);

impl Connection for RecordingConn {
    fn query<'a>(
        &'a mut self,
        text: &'a str,
        _parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        self.0.queries.lock().unwrap().push(format!("conn:{text}"));
        Box::pin(async { Ok(QueryResult::default()) })
    }
}

struct DbHandle(Arc<RecordingDb>);

impl Database for DbHandle {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Postgres
    }

    fn supports_interactive_transactions(&self) -> bool {
        self.0.interactive
    }

    fn stats(&self) -> Option<PoolStats> {
        Some(PoolStats {
            total: 4,
            idle: 3,
            waiting: 0,
        })
    }

    fn query<'a>(
        &'a self,
        text: &'a str,
        _parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        self.0.queries.lock().unwrap().push(format!("pool:{text}"));
        let row = BTreeMap::from([("id".to_owned(), Cell::Text("row-1".to_owned()))]);
        Box::pin(async move {
            Ok(QueryResult {
                rows: vec![row],
                row_count: Some(1),
                fields: Vec::new(),
            })
        })
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        let db = Arc::clone(&self.0);
        Box::pin(async move { Ok(Box::new(RecordingConn(db)) as Box<dyn Connection>) })
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        self.0.begins.fetch_add(1, Ordering::SeqCst);
        let db = Arc::clone(&self.0);
        Box::pin(async move { Ok(Box::new(RecordingTx { db }) as Box<dyn Transaction>) })
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        self.0.closed.fetch_add(1, Ordering::SeqCst);
        Box::pin(async {})
    }
}

struct StubMigrator(Mutex<Vec<Option<String>>>);

impl Migrator for StubMigrator {
    fn migrate<'a>(&'a self, plan: &'a MigrationPlan) -> MigrationFuture<'a> {
        self.0
            .lock()
            .unwrap()
            .push(plan.namespace().map(str::to_owned));
        let applied = plan
            .entries()
            .iter()
            .map(|entry| entry.file.clone())
            .collect();
        Box::pin(async move {
            Ok(MigrationSummary {
                applied,
                skipped: Vec::new(),
                warnings: Vec::new(),
            })
        })
    }
}

struct Translations;

impl Translator for Translations {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("i18n:{key}")
    }
}

#[tokio::test]
async fn database_core_pool_store_and_migrator_bonds_follow_contract() {
    let registry = Registry::default();
    let pool_client = DatabaseClient::new(&registry);
    let store_client = DataStoreClient::new(&registry);
    let migrator_client = MigratorClient::new(&registry);

    assert!(!has_pool(&registry));
    assert!(!has_store(&registry));
    assert!(!has_migrator(&registry));

    assert_eq!(
        get_pool(&registry).err().unwrap().to_string(),
        "Database pool not configured. Call setPool() first."
    );
    assert_eq!(
        get_store(&registry).err().unwrap().to_string(),
        "DataStore not configured. Call setStore() first."
    );
    assert_eq!(
        get_migrator(&registry).err().unwrap().to_string(),
        "Database migrator not configured. Call setMigrator() first."
    );

    registry.bond(I18N, Arc::new(Translations));
    assert_eq!(
        pool_client.get_pool().err().unwrap().to_string(),
        "i18n:database.error.noProvider"
    );
    assert_eq!(
        store_client.get_store().err().unwrap().to_string(),
        "i18n:database.error.storeNotConfigured"
    );

    let raw = Arc::new(RecordingDb::interactive());
    let pool: Arc<dyn Database> = Arc::new(DbHandle(Arc::clone(&raw)));
    set_pool(&registry, Arc::clone(&pool)).unwrap();
    assert!(pool_client.has_pool());
    assert_eq!(
        pool_client.get_pool().unwrap().stats(),
        Some(PoolStats {
            total: 4,
            idle: 3,
            waiting: 0,
        })
    );
    let _ = pool_client.query("SELECT 1", &[]).await.unwrap();
    let mut conn = pool_client.connect().await.unwrap();
    let _ = conn.query("SELECT 2", &[]).await.unwrap();

    // Swappable DataStore bond backed by SqlDataStore supports select + orderBy without limit
    set_store(&registry, Arc::new(SqlDataStore::new(Arc::clone(&pool)))).unwrap();
    assert!(store_client.has_store());
    let store = store_client.get_store().unwrap();
    let rows = store
        .find_many(
            "items",
            FindManyOptions {
                conditions: Some(vec![WhereCondition {
                    field: "active".to_owned(),
                    operator: WhereOperator::Eq,
                    value: Some(json!(true)),
                }]),
                order_by: Some(vec![OrderBy {
                    field: "createdAt".to_owned(),
                    direction: OrderDirection::Desc,
                }]),
                select: Some(vec!["id".to_owned(), "title".to_owned()]),
                limit: None,
                offset: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(rows.len(), 1);
    let queries = raw.queries.lock().unwrap().clone();
    assert!(queries.iter().any(|sql| {
        sql.contains(r#"SELECT "id", "title" FROM "items""#)
            && sql.contains(r#"ORDER BY "createdAt" DESC"#)
            && !sql.contains("LIMIT")
    }));

    // Migrator bond + run_migrations
    let dir = std::env::temp_dir().join(format!("mol-db-mig-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("001_init.sql"), "CREATE TABLE t (id TEXT);").unwrap();
    let migrator = Arc::new(StubMigrator(Mutex::new(Vec::new())));
    set_migrator(&registry, migrator.clone()).unwrap();
    assert!(migrator_client.has_migrator());
    let summary = run_migrations(
        &registry,
        &dir,
        MigrationOptions {
            namespace: Some("app".to_owned()),
            legacy_directories: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(summary.applied, ["001_init.sql"]);
    assert_eq!(*migrator.0.lock().unwrap(), vec![Some("app".to_owned())]);
    let _ = std::fs::remove_dir_all(&dir);

    pool_client.end().await.unwrap();
    assert_eq!(raw.closed.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn database_core_ambient_transactions_join_nested_isolate_tasks_and_guard_non_interactive() {
    let raw = Arc::new(RecordingDb::interactive());
    let db = DbHandle(Arc::clone(&raw));

    assert!(!has_active_transaction());
    let value: Result<u32, DatabaseError> = with_ambient_transaction(&db, || async {
        assert!(has_active_transaction());
        query_in_context(&db, "INSERT 1", &[]).await?;
        // Nested ambient transaction joins the outer one without calling begin() again
        let nested: u32 = with_ambient_transaction(&db, || async {
            assert!(has_active_transaction());
            query_in_context(&db, "INSERT 2", &[]).await?;
            Ok::<_, DatabaseError>(42)
        })
        .await?;
        Ok(nested)
    })
    .await;
    assert_eq!(value.unwrap(), 42);
    assert!(!has_active_transaction());
    assert_eq!(raw.begins.load(Ordering::SeqCst), 1);
    assert_eq!(raw.commits.load(Ordering::SeqCst), 1);
    assert_eq!(raw.rollbacks.load(Ordering::SeqCst), 0);
    assert_eq!(
        *raw.queries.lock().unwrap(),
        vec!["tx:INSERT 1", "tx:INSERT 2"]
    );

    // Dual work + rollback error preserves both causes
    let failing = Arc::new(RecordingDb {
        interactive: true,
        fail_rollback: true,
        ..RecordingDb::default()
    });
    let failing_db = DbHandle(Arc::clone(&failing));
    let err = with_ambient_transaction::<(), DatabaseError, _>(&failing_db, || async {
        Err(DatabaseError::new(ErrorKind::UniqueViolation, None, None))
    })
    .await
    .unwrap_err();
    let cause_text = err.source().unwrap().to_string();
    assert!(cause_text.contains("the work failed and so did the rollback"));
    assert_eq!(failing.rollbacks.load(Ordering::SeqCst), 1);

    // Non-interactive databases (e.g. Cloudflare D1) fail fast with actionable guidance
    let non_interactive = Arc::new(RecordingDb::default());
    let d1_db = DbHandle(Arc::clone(&non_interactive));
    let d1_err = with_transaction::<(), DatabaseError>(&d1_db, |_| Box::pin(async { Ok(()) }))
        .await
        .unwrap_err();
    assert!(
        d1_err
            .source()
            .unwrap()
            .to_string()
            .contains("no interactive transactions")
    );
    assert_eq!(non_interactive.begins.load(Ordering::SeqCst), 0);
}

#[test]
fn database_core_query_guards_config_and_sql_compatibility_match_contract() {
    // Query guards
    assert!(assert_where_conditions(&json!([]), "findOne").is_ok());
    assert!(
        assert_where_conditions(
            &json!([{"field": "id", "operator": "=", "value": "1"}]),
            "findOne"
        )
        .is_ok()
    );
    assert!(
        assert_where_conditions(&json!({"where": []}), "findOne")
            .unwrap_err()
            .to_string()
            .contains("not an object wrapping `where`")
    );
    assert!(assert_optional_where_conditions(None).is_ok());
    assert!(assert_find_many_options(None).is_ok());
    assert!(
        assert_find_many_options(Some(&json!([])))
            .unwrap_err()
            .to_string()
            .contains("not a bare condition array")
    );
    assert!(
        assert_find_many_options(Some(&json!({"filter": []})))
            .unwrap_err()
            .to_string()
            .contains("Filters belong under `where`")
    );
    assert!(
        assert_find_many_options(Some(&json!({"field": "id", "operator": "=", "value": "1"})))
            .unwrap_err()
            .to_string()
            .contains("single condition")
    );
    assert!(
        assert_find_many_options(Some(&json!({"select": [""]})))
            .unwrap_err()
            .to_string()
            .contains("select[0]")
    );
    assert!(
        assert_find_many_options(Some(&json!({
            "where": [{"field": "status", "operator": "=", "value": "open"}],
            "orderBy": [{"field": "createdAt", "direction": "desc"}],
            "select": ["id", "title"]
        })))
        .is_ok()
    );

    // DatabaseConfig SSL bool vs object round-trip
    let cfg = DatabaseConfig {
        host: Some("db.example.test".to_owned()),
        port: Some(5432),
        connection_timeout_millis: Some(5000),
        idle_timeout_millis: Some(30000),
        ssl: Some(DatabaseSsl::Config {
            reject_unauthorized: Some(true),
            ca: Some("pem".to_owned()),
            key: None,
            cert: None,
        }),
        ..DatabaseConfig::default()
    };
    let wire = to_value(&cfg).unwrap();
    assert_eq!(wire["connectionTimeoutMillis"], 5000);
    assert_eq!(wire["ssl"]["rejectUnauthorized"], true);
    assert_eq!(from_value::<DatabaseConfig>(wire).unwrap(), cfg);

    let bool_ssl: DatabaseConfig = from_value(json!({"ssl": true})).unwrap();
    assert_eq!(bool_ssl.ssl, Some(DatabaseSsl::Enabled(true)));

    // SqlRequirement & SqlCompatibilityIssue serde
    let req = SqlRequirement {
        feature: SqlFeature::UniquePartialIndex,
        detail: "partial unique".to_owned(),
        statement: "CREATE UNIQUE INDEX ... WHERE deletedAt IS NULL".to_owned(),
        source: Some("001.sql".to_owned()),
    };
    let req_wire = to_value(&req).unwrap();
    assert_eq!(req_wire["feature"], "unique-partial-index");
    assert_eq!(from_value::<SqlRequirement>(req_wire).unwrap(), req);

    let issue = SqlCompatibilityIssue {
        kind: SqlCompatibilityIssueKind::MissingCapability,
        feature: SqlFeature::FkReferentialAction,
        detail: "ON DELETE CASCADE".to_owned(),
        statement: "ALTER TABLE ...".to_owned(),
        source: None,
        message: "unsupported".to_owned(),
    };
    let issue_wire = to_value(&issue).unwrap();
    assert_eq!(issue_wire["kind"], "missing-capability");
    assert_eq!(
        from_value::<SqlCompatibilityIssue>(issue_wire).unwrap(),
        issue
    );

    let opts = SqlCompatibilityOptions {
        provider: Some("mysql".to_owned()),
        source: None,
    };
    assert_eq!(to_value(&opts).unwrap(), json!({"provider": "mysql"}));
}
