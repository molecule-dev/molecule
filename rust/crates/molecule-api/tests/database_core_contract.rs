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
        Comparison, DataStore, DataStoreClient, DataStoreProvider, Filter, FindManyOptions,
        Identifier, MAX_DEFAULT_LIMIT, OrderBy, OrderDirection, SqlDataStore, WhereCondition,
        WhereOperator, get_store, has_store, set_store,
    },
    database::{
        Cell, Connection, Database, DatabaseClient, DatabaseConfig, DatabaseError, DatabaseFuture,
        DatabaseSsl, ErrorKind, Field, Parameter, PoolStats, QueryResult, SqlDialect, Transaction,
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

    // Swappable DataStore bond backed by SqlDataStore supports select + orderBy with default cap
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
            && sql.contains("LIMIT $2")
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

#[derive(Clone, Debug, PartialEq)]
enum RecordedParam {
    Null,
    Boolean(bool),
    Integer(i64),
    Text(String),
    Uuid(uuid::Uuid),
    Date(String),
    Timestamp(String),
    Other(&'static str),
}

fn record_params(params: &[Parameter<'_>]) -> Vec<RecordedParam> {
    params
        .iter()
        .map(|param| match param {
            Parameter::Null(_) => RecordedParam::Null,
            Parameter::Boolean(v) => RecordedParam::Boolean(*v),
            Parameter::Integer(v) => RecordedParam::Integer(*v),
            Parameter::Text(v) => RecordedParam::Text((*v).to_owned()),
            Parameter::Uuid(v) => RecordedParam::Uuid(*v),
            Parameter::Date(v) => RecordedParam::Date(v.to_string()),
            Parameter::Timestamp(v) => RecordedParam::Timestamp(v.to_rfc3339()),
            _ => RecordedParam::Other("other"),
        })
        .collect()
}

struct DialectDb {
    dialect: SqlDialect,
    uuid_pk: bool,
    log: Mutex<Vec<(String, String, Vec<RecordedParam>)>>,
    nested_begins: AtomicUsize,
}

impl DialectDb {
    fn new(dialect: SqlDialect, uuid_pk: bool) -> Arc<Self> {
        Arc::new(Self {
            dialect,
            uuid_pk,
            log: Mutex::new(Vec::new()),
            nested_begins: AtomicUsize::new(0),
        })
    }

    fn respond(&self, via: &str, text: &str, parameters: &[Parameter<'_>]) -> QueryResult {
        self.log
            .lock()
            .unwrap()
            .push((via.to_owned(), text.to_owned(), record_params(parameters)));
        if text.starts_with("SHOW FULL COLUMNS FROM") {
            return QueryResult {
                rows: vec![
                    BTreeMap::from([
                        ("Field".to_owned(), Cell::Text("id".to_owned())),
                        ("Type".to_owned(), Cell::Text("int".to_owned())),
                        ("Key".to_owned(), Cell::Text("PRI".to_owned())),
                        ("Extra".to_owned(), Cell::Text("auto_increment".to_owned())),
                    ]),
                    BTreeMap::from([
                        ("Field".to_owned(), Cell::Text("created_at".to_owned())),
                        ("Type".to_owned(), Cell::Text("datetime(3)".to_owned())),
                        ("Key".to_owned(), Cell::Text(String::new())),
                        ("Extra".to_owned(), Cell::Text(String::new())),
                    ]),
                    BTreeMap::from([
                        ("Field".to_owned(), Cell::Text("due_date".to_owned())),
                        ("Type".to_owned(), Cell::Text("date".to_owned())),
                        ("Key".to_owned(), Cell::Text(String::new())),
                        ("Extra".to_owned(), Cell::Text(String::new())),
                    ]),
                    BTreeMap::from([
                        ("Field".to_owned(), Cell::Text("title".to_owned())),
                        ("Type".to_owned(), Cell::Text("varchar(255)".to_owned())),
                        ("Key".to_owned(), Cell::Text(String::new())),
                        ("Extra".to_owned(), Cell::Text(String::new())),
                    ]),
                ],
                row_count: Some(4),
                fields: Vec::new(),
            };
        }
        if text.contains("SELECT LAST_INSERT_ID()") {
            return QueryResult {
                rows: vec![BTreeMap::from([("id".to_owned(), Cell::Integer(7))])],
                row_count: Some(1),
                fields: Vec::new(),
            };
        }
        if text.contains("LEFT JOIN") && text.contains("ON FALSE") {
            return QueryResult {
                rows: Vec::new(),
                row_count: Some(0),
                fields: vec![Field {
                    name: "id".to_owned(),
                    data_type_id: if self.uuid_pk { Some(2950) } else { Some(25) },
                }],
            };
        }
        if text.starts_with("SELECT ") && text.contains("FOR UPDATE") {
            return QueryResult {
                rows: vec![BTreeMap::from([
                    ("id".to_owned(), Cell::Integer(7)),
                    ("title".to_owned(), Cell::Text("old".to_owned())),
                ])],
                row_count: Some(1),
                fields: Vec::new(),
            };
        }
        QueryResult {
            rows: vec![BTreeMap::from([
                ("id".to_owned(), Cell::Integer(7)),
                ("title".to_owned(), Cell::Text("ok".to_owned())),
            ])],
            row_count: Some(1),
            fields: Vec::new(),
        }
    }
}

struct DialectTx(Arc<DialectDb>);

impl Connection for DialectTx {
    fn sql_dialect(&self) -> SqlDialect {
        self.0.dialect
    }

    fn query<'a>(
        &'a mut self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        let res = self.0.respond("tx", text, parameters);
        Box::pin(async move { Ok(res) })
    }
}

impl Transaction for DialectTx {
    fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn Transaction + '_>> {
        self.0.nested_begins.fetch_add(1, Ordering::SeqCst);
        let db = Arc::clone(&self.0);
        Box::pin(async move { Ok(Box::new(DialectTx(db)) as Box<dyn Transaction>) })
    }

    fn commit<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        Box::pin(async { Ok(()) })
    }

    fn rollback<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        Box::pin(async { Ok(()) })
    }
}

struct DialectHandle(Arc<DialectDb>);

impl Database for DialectHandle {
    fn sql_dialect(&self) -> SqlDialect {
        self.0.dialect
    }

    fn supports_interactive_transactions(&self) -> bool {
        true
    }

    fn query<'a>(
        &'a self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        let res = self.0.respond("pool", text, parameters);
        Box::pin(async move { Ok(res) })
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        let db = Arc::clone(&self.0);
        Box::pin(async move { Ok(Box::new(DialectTx(db)) as Box<dyn Connection>) })
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        let db = Arc::clone(&self.0);
        Box::pin(async move { Ok(Box::new(DialectTx(db)) as Box<dyn Transaction>) })
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async {})
    }
}

#[tokio::test]
async fn data_store_duckdb_dialect_ambient_tx_and_find_many_limit_semantics() {
    // SqlDialect::DuckDb uses ANSI double-quote identifier quoting
    let duck_raw = DialectDb::new(SqlDialect::DuckDb, false);
    let duck_pool: Arc<dyn Database> = Arc::new(DialectHandle(Arc::clone(&duck_raw)));
    let duck_store = SqlDataStore::new(Arc::clone(&duck_pool));

    // Default limit cap = 10_000, clamping > 10_000, and limit = 0
    let _ = duck_store
        .find_many("events", FindManyOptions::default())
        .await
        .unwrap();
    let _ = duck_store
        .find_many(
            "events",
            FindManyOptions {
                limit: Some(50_000),
                ..FindManyOptions::default()
            },
        )
        .await
        .unwrap();
    let _ = duck_store
        .find_many(
            "events",
            FindManyOptions {
                limit: Some(0),
                offset: Some(5),
                ..FindManyOptions::default()
            },
        )
        .await
        .unwrap();

    let log = duck_raw.log.lock().unwrap().clone();
    assert_eq!(log[0].1, r#"SELECT * FROM "events" LIMIT $1"#);
    assert_eq!(
        log[0].2,
        vec![RecordedParam::Integer(i64::from(MAX_DEFAULT_LIMIT))]
    );
    assert_eq!(
        log[1].2,
        vec![RecordedParam::Integer(i64::from(MAX_DEFAULT_LIMIT))]
    );
    assert_eq!(log[2].1, r#"SELECT * FROM "events" LIMIT $1 OFFSET $2"#);
    assert_eq!(
        log[2].2,
        vec![RecordedParam::Integer(0), RecordedParam::Integer(5)]
    );

    // DataStore reads and writes inside with_ambient_transaction route through the active tx
    let pg_raw = DialectDb::new(SqlDialect::Postgres, false);
    let pg_pool: Arc<dyn Database> = Arc::new(DialectHandle(Arc::clone(&pg_raw)));
    let pg_store = SqlDataStore::new(Arc::clone(&pg_pool));
    with_ambient_transaction(pg_pool.as_ref(), || async {
        let _ = pg_store
            .find_many("items", FindManyOptions::default())
            .await?;
        let mut data = serde_json::Map::new();
        data.insert("title".to_owned(), json!("in-tx"));
        let _ = pg_store.create("items", &data).await?;
        Ok::<_, DatabaseError>(())
    })
    .await
    .unwrap();
    let pg_log = pg_raw.log.lock().unwrap().clone();
    assert_eq!(pg_log.len(), 2);
    assert!(pg_log.iter().all(|(via, _, _)| via == "tx"));
}

#[tokio::test]
async fn data_store_mysql_offset_without_limit_iso_datetime_coercion_and_ambient_nested_tx() {
    let mysql_raw = DialectDb::new(SqlDialect::Mysql, false);
    let mysql_pool: Arc<dyn Database> = Arc::new(DialectHandle(Arc::clone(&mysql_raw)));
    let ds = DataStore::new(Arc::clone(&mysql_pool));
    let table = Identifier::new("tasks").unwrap();

    // MySQL OFFSET without LIMIT emits LIMIT 18446744073709551615 OFFSET $1
    let _ = ds
        .find_with_options(&table, None, &[], &[], None, Some(15))
        .await
        .unwrap();
    {
        let log = mysql_raw.log.lock().unwrap();
        assert_eq!(
            log[0].1,
            "SELECT * FROM `tasks` LIMIT 18446744073709551615 OFFSET $1"
        );
        assert_eq!(log[0].2, vec![RecordedParam::Integer(15)]);
    }
    mysql_raw.log.lock().unwrap().clear();

    // MySQL ISO-8601 datetime coercion on create, update_where, and update_count + ambient tx savepoint
    let iso = "2026-07-04T15:30:45.123Z";
    let fields = [
        (Identifier::new("created_at").unwrap(), Parameter::Text(iso)),
        (Identifier::new("due_date").unwrap(), Parameter::Text(iso)),
        (Identifier::new("title").unwrap(), Parameter::Text(iso)),
    ];
    with_ambient_transaction(mysql_pool.as_ref(), || async {
        let _ = ds.create(&table, &fields, &[]).await?;
        let filter = [Filter {
            column: Identifier::new("id").unwrap(),
            comparison: Comparison::Equal(Parameter::Integer(7)),
        }];
        let _ = ds.update_where(&table, &filter, &fields).await?;
        let _ = ds.update_count(&table, &filter, &fields).await?;
        Ok::<_, DatabaseError>(())
    })
    .await
    .unwrap();

    assert_eq!(mysql_raw.nested_begins.load(Ordering::SeqCst), 2);
    let log = mysql_raw.log.lock().unwrap().clone();
    assert!(log.iter().all(|(via, _, _)| via == "tx"));

    let insert_entry = log
        .iter()
        .find(|(_, sql, _)| sql.starts_with("INSERT INTO `tasks`"))
        .unwrap();
    assert_eq!(
        insert_entry.2,
        vec![
            RecordedParam::Timestamp("2026-07-04T15:30:45.123+00:00".to_owned()),
            RecordedParam::Date("2026-07-04".to_owned()),
            RecordedParam::Text(iso.to_owned()),
        ]
    );

    let update_entries: Vec<_> = log
        .iter()
        .filter(|(_, sql, _)| sql.starts_with("UPDATE `tasks` SET"))
        .collect();
    assert_eq!(update_entries.len(), 2);
    for entry in update_entries {
        assert_eq!(
            entry.2[0..3],
            [
                RecordedParam::Timestamp("2026-07-04T15:30:45.123+00:00".to_owned()),
                RecordedParam::Date("2026-07-04".to_owned()),
                RecordedParam::Text(iso.to_owned()),
            ]
        );
    }
}

#[tokio::test]
async fn data_store_postgres_null_literal_and_uuid_id_binding_contract() {
    // 1) Value::Null emits SQL NULL instead of binding a Text OID parameter
    let pg_raw = DialectDb::new(SqlDialect::Postgres, true);
    let pg_pool: Arc<dyn Database> = Arc::new(DialectHandle(Arc::clone(&pg_raw)));
    let store = SqlDataStore::new(Arc::clone(&pg_pool));

    let mut create_data = serde_json::Map::new();
    create_data.insert("count".to_owned(), serde_json::Value::Null);
    create_data.insert("title".to_owned(), json!("nullable-row"));
    let _ = store.create("records", &create_data).await.unwrap();

    let insert_entry = pg_raw
        .log
        .lock()
        .unwrap()
        .iter()
        .find(|(_, sql, _)| sql.starts_with(r#"INSERT INTO "records""#))
        .unwrap()
        .clone();
    assert!(insert_entry.1.contains("VALUES (NULL, $1)"));
    assert_eq!(
        insert_entry.2,
        vec![RecordedParam::Text("nullable-row".to_owned())]
    );
    pg_raw.log.lock().unwrap().clear();

    // 2) Valid UUID string binds Parameter::Uuid on Postgres UUID PK tables
    let id_str = "550e8400-e29b-41d4-a716-446655440000";
    let expected_uuid = uuid::Uuid::parse_str(id_str).unwrap();
    let _ = store.find_by_id("records", &json!(id_str)).await.unwrap();
    let select_entry = pg_raw
        .log
        .lock()
        .unwrap()
        .iter()
        .find(|(_, sql, _)| sql.contains(r#"WHERE "id" = $1"#))
        .unwrap()
        .clone();
    assert_eq!(select_entry.2[0], RecordedParam::Uuid(expected_uuid));
    pg_raw.log.lock().unwrap().clear();

    // 3) Malformed non-UUID string on UUID PK table returns None / affected 0 without querying rows
    assert!(
        store
            .find_by_id("records", &json!("not-a-uuid"))
            .await
            .unwrap()
            .is_none()
    );
    let update_res = store
        .update_by_id("records", &json!("not-a-uuid"), &create_data)
        .await
        .unwrap();
    assert_eq!(update_res.affected, 0);
    assert!(update_res.data.is_none());
    let delete_res = store
        .delete_by_id("records", &json!("not-a-uuid"))
        .await
        .unwrap();
    assert_eq!(delete_res.affected, 0);
    assert!(delete_res.data.is_none());
    assert!(
        !pg_raw
            .log
            .lock()
            .unwrap()
            .iter()
            .any(|(_, sql, _)| sql.contains(r#"WHERE "id" = "#))
    );

    // 4) Non-UUID Postgres table binds Parameter::Text as usual
    let text_pg = DialectDb::new(SqlDialect::Postgres, false);
    let text_store = SqlDataStore::new(Arc::new(DialectHandle(Arc::clone(&text_pg))));
    let _ = text_store
        .find_by_id("slugs", &json!("custom-slug"))
        .await
        .unwrap();
    let slug_entry = text_pg
        .log
        .lock()
        .unwrap()
        .iter()
        .find(|(_, sql, _)| sql.contains(r#"WHERE "id" = $1"#))
        .unwrap()
        .clone();
    assert_eq!(
        slug_entry.2[0],
        RecordedParam::Text("custom-slug".to_owned())
    );
}
