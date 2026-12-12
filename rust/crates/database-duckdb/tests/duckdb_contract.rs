use std::{path::PathBuf, sync::Arc, time::Duration};

use molecule_api::database::{Cell, Database, ErrorKind, Parameter, ParameterType};
use molecule_api_database_duckdb::{Config, DuckDb, Location};
use serde_json::json;

#[tokio::test]
async fn native_duckdb_roundtrips_bound_values_and_persistent_rows() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("rust-native-fixture.duckdb");
    let database = DuckDb::open(Config {
        location: Location::File(path.clone()),
    })
    .await
    .unwrap();
    database
        .query(
            "CREATE TABLE fixture (id BIGINT PRIMARY KEY, title VARCHAR NOT NULL, enabled BOOLEAN, payload BLOB, note VARCHAR)",
            &[],
        )
        .await
        .unwrap();
    let inserted = database
        .query(
            "INSERT INTO fixture VALUES ($1, $2, $3, $4, $5)",
            &[
                Parameter::Integer(9),
                Parameter::Text("quoted ' input"),
                Parameter::Boolean(true),
                Parameter::Bytes(&[0, 17, 255]),
                Parameter::Null(ParameterType::Text),
            ],
        )
        .await
        .unwrap();
    assert_eq!(inserted.row_count, Some(1));
    assert!(inserted.rows.is_empty());
    let duplicate = database
        .query(
            "INSERT INTO fixture (id, title) VALUES (9, 'duplicate')",
            &[],
        )
        .await
        .unwrap_err();
    assert_eq!(duplicate.kind(), ErrorKind::UniqueViolation);
    let missing = database
        .query("INSERT INTO fixture (id) VALUES (10)", &[])
        .await
        .unwrap_err();
    assert_eq!(missing.kind(), ErrorKind::NotNullViolation);
    database.close().await;
    assert_eq!(
        database.query("SELECT 1", &[]).await.unwrap_err().kind(),
        ErrorKind::Connection
    );

    let reopened = DuckDb::open(Config {
        location: Location::File(path),
    })
    .await
    .unwrap();
    let answer = reopened
        .query(
            "SELECT title, enabled, payload, note FROM fixture WHERE id = ?",
            &[Parameter::Integer(9)],
        )
        .await
        .unwrap();
    assert_eq!(answer.row_count, Some(1));
    assert_eq!(
        answer
            .fields
            .iter()
            .map(|field| field.name.as_str())
            .collect::<Vec<_>>(),
        ["title", "enabled", "payload", "note"]
    );
    assert_eq!(answer.rows[0]["title"], Cell::Text("quoted ' input".into()));
    assert_eq!(answer.rows[0]["enabled"], Cell::Boolean(true));
    assert_eq!(answer.rows[0]["payload"], Cell::Bytes(vec![0, 17, 255]));
    assert_eq!(answer.rows[0]["note"], Cell::Null);

    let types = reopened
        .query("SELECT [1, NULL, 3] AS list_value, {'key': 4} AS record_value, DATE '1969-12-31' AS date_value", &[])
        .await
        .unwrap();
    assert_eq!(types.rows[0]["list_value"], Cell::Json(json!([1, null, 3])));
    assert_eq!(types.rows[0]["record_value"], Cell::Json(json!({"key": 4})));
    assert_eq!(types.rows[0]["date_value"], Cell::Text("1969-12-31".into()));
}

#[tokio::test]
async fn native_duckdb_leases_serialize_waiters_and_roll_back_on_drop() {
    let database = Arc::new(DuckDb::open(Config::default()).await.unwrap());
    {
        let mut lease = database.connect().await.unwrap();
        lease
            .query("CREATE TABLE fixture (id INTEGER PRIMARY KEY)", &[])
            .await
            .unwrap();
    }
    let mut transaction = database.begin().await.unwrap();
    transaction
        .query("INSERT INTO fixture VALUES (1)", &[])
        .await
        .unwrap();
    assert!(matches!(
        transaction.begin_nested().await,
        Err(error) if error.kind() == ErrorKind::Query
    ));
    let mut reading = Box::pin(database.query("SELECT id FROM fixture ORDER BY id", &[]));
    assert!(
        tokio::time::timeout(Duration::from_millis(20), &mut reading)
            .await
            .is_err()
    );
    drop(transaction);
    assert!(
        tokio::time::timeout(Duration::from_secs(3), reading)
            .await
            .unwrap()
            .unwrap()
            .rows
            .is_empty()
    );

    let mut committed = database.begin().await.unwrap();
    committed
        .query("INSERT INTO fixture VALUES (2)", &[])
        .await
        .unwrap();
    committed.commit().await.unwrap();
    let mut rolled_back = database.begin().await.unwrap();
    rolled_back
        .query("INSERT INTO fixture VALUES (3)", &[])
        .await
        .unwrap();
    rolled_back.rollback().await.unwrap();
    let answer = database
        .query("SELECT id FROM fixture ORDER BY id", &[])
        .await
        .unwrap();
    assert_eq!(answer.rows.len(), 1);
    assert_eq!(answer.rows[0]["id"], Cell::Integer(2));
}

#[tokio::test]
async fn native_duckdb_disables_external_file_access_by_default() {
    let database = DuckDb::open(Config::default()).await.unwrap();
    let error = database
        .query(
            "SELECT * FROM read_csv('/tmp/rust-private-fixture.csv')",
            &[],
        )
        .await
        .unwrap_err();
    assert_eq!(error.kind(), ErrorKind::Query);
    assert!(matches!(
        DuckDb::open(Config { location: Location::File(PathBuf::from("rust-relative.duckdb")) }).await,
        Err(error) if error.kind() == ErrorKind::InvalidParameters
    ));
}

#[tokio::test]
async fn native_duckdb_rejects_bound_batches_before_the_first_statement() {
    let database = DuckDb::open(Config::default()).await.unwrap();
    database
        .query(
            "CREATE TABLE fixture (id INTEGER); INSERT INTO fixture VALUES (10);",
            &[],
        )
        .await
        .unwrap();
    let error = database
        .query(
            "INSERT INTO fixture VALUES (20); SELECT ?",
            &[Parameter::Integer(99)],
        )
        .await
        .unwrap_err();
    assert_eq!(error.kind(), ErrorKind::InvalidParameters);
    let rows = database
        .query(
            "SELECT id, $value$literal;value$value$ AS text FROM fixture WHERE id = ?; -- comment",
            &[Parameter::Integer(10)],
        )
        .await
        .unwrap();
    assert_eq!(rows.rows[0]["text"], Cell::Text("literal;value".into()));
    assert_eq!(
        database
            .query("SELECT COUNT(*) AS n FROM fixture", &[])
            .await
            .unwrap()
            .rows[0]["n"],
        Cell::Integer(1)
    );
    assert_eq!(
        database
            .query("BEGIN TRANSACTION", &[])
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::InvalidParameters
    );
}

#[tokio::test]
async fn duckdb_ddl_translation_capabilities_and_migrator_contract() {
    use molecule_api::database::{
        migration::{MigrationError, MigrationPlan, Migrator},
        sql_compatibility::{SqlFeature, SqlSupport},
    };
    use molecule_api_database_duckdb::{
        DuckDbMigrator, TranslateError, is_idempotency_error, referential_actions_in,
        split_sql_columns, sql_capabilities, translate_ddl_to_duckdb,
    };

    let caps = sql_capabilities();
    assert_eq!(
        caps[&SqlFeature::FkReferentialAction].support,
        SqlSupport::Unsupported
    );
    assert_eq!(
        caps[&SqlFeature::PartialIndex].support,
        SqlSupport::Translated
    );
    assert_eq!(
        caps[&SqlFeature::UniquePartialIndex].support,
        SqlSupport::Translated
    );

    assert_eq!(
        split_sql_columns("lower(email), coalesce(a, b), \"x,y\""),
        vec!["lower(email)", "coalesce(a, b)", "\"x,y\""]
    );

    // jsonb outside comments/strings becomes json; literals and comments stay untouched.
    let translated = translate_ddl_to_duckdb(
        "CREATE TABLE docs (\n\
           id VARCHAR PRIMARY KEY,\n\
           -- jsonb in comment stays jsonb\n\
           meta JSONB NOT NULL DEFAULT '{\"type\":\"jsonb\"}',\n\
           deleted_at TIMESTAMP,\n\
           slug VARCHAR\n\
         );\n\
         CREATE INDEX idx_docs_meta ON public.\"docs\" USING gin (meta) WHERE deleted_at IS NULL;\n\
         CREATE UNIQUE INDEX idx_docs_slug ON docs (slug) WHERE deleted_at IS NULL;",
        Some("001_docs.sql"),
    )
    .unwrap();
    assert!(translated.contains("meta json NOT NULL DEFAULT '{\"type\":\"jsonb\"}'"));
    assert!(translated.contains("-- jsonb in comment stays jsonb"));
    assert!(!translated.contains("USING gin"));
    assert!(translated.contains("CREATE INDEX idx_docs_meta ON public.\"docs\" (meta);"));
    assert!(
        translated.contains(
            "CREATE UNIQUE INDEX idx_docs_slug ON docs ((CASE WHEN (deleted_at IS NULL) THEN (slug) END));"
        )
    );

    // Referential actions: NO ACTION / RESTRICT / comments / strings allowed; CASCADE / SET NULL refused.
    assert!(
        referential_actions_in(
            "CREATE TABLE t (a INT REFERENCES p(id) ON DELETE NO ACTION ON UPDATE RESTRICT, note TEXT DEFAULT 'ON DELETE CASCADE'); -- ON UPDATE SET NULL"
        )
        .is_empty()
    );
    let err = translate_ddl_to_duckdb(
        "CREATE TABLE child (parent_id INT REFERENCES parent(id) ON DELETE CASCADE);",
        Some("002_child.sql"),
    )
    .unwrap_err();
    match err {
        TranslateError::UnsupportedFeature(unsupported) => {
            assert_eq!(unsupported.feature(), SqlFeature::FkReferentialAction);
            assert_eq!(unsupported.detail(), "ON DELETE CASCADE");
            assert_eq!(unsupported.source_name(), Some("002_child.sql"));
        }
        other => panic!("expected UnsupportedFeature, got {other:?}"),
    }

    // Index options before WHERE are refused cleanly.
    let opt_err = translate_ddl_to_duckdb(
        "CREATE INDEX idx_opts ON docs (slug) WITH (fillfactor = 80) WHERE deleted_at IS NULL;",
        Some("003_opts.sql"),
    )
    .unwrap_err();
    assert!(matches!(
        opt_err,
        TranslateError::UnsupportedIndexOptions(ref opts) if opts.contains("fillfactor")
    ));

    // Idempotency error matching matches DuckDB's catalog errors and rejects unrelated text.
    assert!(is_idempotency_error(
        "Catalog Error: Table with name \"docs\" already exists!"
    ));
    assert!(is_idempotency_error(
        "Catalog Error: Index with name \"idx_a\" already exists! — in: CREATE INDEX ..."
    ));
    assert!(!is_idempotency_error(
        "Parser Error: syntax error near \"already exists!\""
    ));

    // End-to-end DuckDbMigrator: outer BEGIN/COMMIT stripped, unique partial index enforced by DuckDB, ledger skips on rerun.
    let db = Arc::new(DuckDb::open(Config::default()).await.unwrap());
    let migrator = DuckDbMigrator::new(db.clone());
    let plan = MigrationPlan::embedded(
        "app",
        [
            (
                "001_init.sql",
                "BEGIN TRANSACTION;\n\
                 CREATE TABLE items (id VARCHAR PRIMARY KEY, slug VARCHAR, meta JSONB, deleted_at TIMESTAMP);\n\
                 CREATE INDEX idx_items_meta ON items USING btree (meta) WHERE deleted_at IS NULL;\n\
                 CREATE UNIQUE INDEX idx_items_active_slug ON items (slug) WHERE deleted_at IS NULL;\n\
                 COMMIT;",
            ),
            (
                "002_seed.sql",
                "INSERT INTO items (id, slug, meta, deleted_at) VALUES ('a', 'hello', '{\"k\":1}', NULL);",
            ),
        ],
    )
    .unwrap();

    let first = migrator.migrate(&plan).await.unwrap();
    assert_eq!(first.applied, vec!["001_init.sql", "002_seed.sql"]);
    assert!(first.skipped.is_empty());

    // Unique partial index rewritten to CASE WHEN enforces uniqueness only for active rows!
    let dup_active = db
        .query(
            "INSERT INTO items (id, slug, meta, deleted_at) VALUES ('b', 'hello', '{}', NULL)",
            &[],
        )
        .await
        .unwrap_err();
    assert_eq!(dup_active.kind(), ErrorKind::UniqueViolation);
    // Soft-deleted rows with the same slug are allowed (NULL keys remain distinct in DuckDB).
    db.query(
        "INSERT INTO items (id, slug, meta, deleted_at) VALUES ('c', 'hello', '{}', TIMESTAMPTZ '2026-01-01 00:00:00+00')",
        &[],
    )
    .await
    .unwrap();
    db.query(
        "INSERT INTO items (id, slug, meta, deleted_at) VALUES ('d', 'hello', '{}', TIMESTAMPTZ '2026-01-02 00:00:00+00')",
        &[],
    )
    .await
    .unwrap();

    // Second run skips both files recorded in `_molecule_migrations`.
    let second = migrator.migrate(&plan).await.unwrap();
    assert!(second.applied.is_empty());
    assert_eq!(second.skipped, vec!["001_init.sql", "002_seed.sql"]);

    // Interior COMMIT is rejected; UnsupportedSql fails immediately.
    let bad_tx = MigrationPlan::embedded(
        "app",
        [(
            "003_bad_tx.sql",
            "CREATE TABLE x (id INT); COMMIT; CREATE TABLE y (id INT);",
        )],
    )
    .unwrap();
    assert!(matches!(
        migrator.migrate(&bad_tx).await,
        Err(MigrationError::InvalidTransaction { ref file }) if file == "003_bad_tx.sql"
    ));

    let fk_plan = MigrationPlan::embedded(
        "app",
        [(
            "004_fk.sql",
            "CREATE TABLE c (p INT REFERENCES items(id) ON DELETE CASCADE);",
        )],
    )
    .unwrap();
    assert!(matches!(
        migrator.migrate(&fk_plan).await,
        Err(MigrationError::UnsupportedSql {
            ref file,
            feature: SqlFeature::FkReferentialAction,
            ..
        }) if file == "004_fk.sql"
    ));

    // Multi-file failure aggregates all broken files in one run.
    let multi_bad = MigrationPlan::embedded(
        "app",
        [
            ("005_bad1.sql", "NOT VALID SQL ONE"),
            ("006_bad2.sql", "NOT VALID SQL TWO"),
        ],
    )
    .unwrap();
    assert!(matches!(
        migrator.migrate(&multi_bad).await,
        Err(MigrationError::MultipleFiles(ref errs)) if errs.len() == 2
    ));
}

#[tokio::test]
async fn duckdb_store_json_columns_ambient_tx_options_stats_and_lifecycle() {
    use std::{future::Future, pin::Pin, sync::Mutex};

    use molecule_api::{
        bond::Registry,
        data_store::{
            DataStoreProvider, FindManyOptions, OrderBy, OrderDirection, WhereCondition,
            WhereOperator,
        },
        database::{PoolStats, with_ambient_transaction},
        process_lifecycle::{
            Check, Hook, HookReport, LivenessReport, PROCESS_LIFECYCLE, Phase, ProcessLifecycle,
            ReadinessReport, RequestGuard, ShutdownReport, Unregister, WarmupReport,
        },
        secrets::Definitions,
    };
    use molecule_api_database_duckdb::{OpenOptions, create_store, register_duckdb_definitions};
    use serde_json::{Map, Value};

    // Secret definition parity.
    let defs = Definitions::default();
    register_duckdb_definitions(&defs);
    let path_def = defs.get("DUCKDB_PATH").unwrap();
    assert!(!path_def.required);
    assert_eq!(path_def.example.as_deref(), Some("./data/app.duckdb"));
    assert_eq!(
        path_def.default.as_ref().map(|v| v.expose()),
        Some("./data/app.duckdb")
    );

    // OpenOptions (memory_limit, threads, read_only) + PoolStats + Value::Map.
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("store-fixture.duckdb");
    let db = Arc::new(
        DuckDb::open_with_options(OpenOptions {
            location: Location::File(db_path.clone()),
            memory_limit: "256MB".to_owned(),
            threads: 2,
            ..OpenOptions::default()
        })
        .await
        .unwrap(),
    );
    assert_eq!(
        db.stats(),
        Some(PoolStats {
            total: 1,
            idle: 1,
            waiting: 0
        })
    );
    {
        let _lease = db.connect().await.unwrap();
        assert_eq!(
            db.stats(),
            Some(PoolStats {
                total: 1,
                idle: 0,
                waiting: 0
            })
        );
    }
    assert_eq!(db.stats().unwrap().idle, 1);

    let map_row = db
        .query("SELECT MAP {'a': 1, 'b': 2} AS mapping", &[])
        .await
        .unwrap();
    assert_eq!(
        map_row.rows[0]["mapping"],
        Cell::Json(json!({"a": 1, "b": 2}))
    );

    // DataStoreProvider CRUD with JSON column parsing, auto-UUID id, filters, and ambient transactions.
    db.query(
        "CREATE TABLE records (id VARCHAR PRIMARY KEY, name VARCHAR NOT NULL, score INTEGER, meta JSON, note VARCHAR)",
        &[],
    )
    .await
    .unwrap();
    let store = create_store(db.clone());

    let mut create_input = Map::new();
    create_input.insert("name".into(), json!("Alpha_100%"));
    create_input.insert("score".into(), json!(10));
    create_input.insert("meta".into(), json!({"nested": [1, true, "ok"]}));
    let created = store.create("records", &create_input).await.unwrap();
    assert_eq!(created.affected, 1);
    let created_row = created.data.unwrap();
    let id = created_row["id"].as_str().unwrap().to_owned();
    assert_eq!(id.len(), 36);
    // JSON column is automatically parsed into Value::Object, not a JSON string!
    assert_eq!(created_row["meta"], json!({"nested": [1, true, "ok"]}));

    let fetched = store
        .find_by_id("records", &Value::String(id.clone()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fetched["meta"], json!({"nested": [1, true, "ok"]}));

    // Empty update_by_id returns the existing row cleanly without syntax errors.
    let noop = store
        .update_by_id("records", &Value::String(id.clone()), &Map::new())
        .await
        .unwrap();
    assert_eq!(noop.affected, 1);
    assert_eq!(noop.data.unwrap()["name"], json!("Alpha_100%"));

    // Real update_by_id updates and returns parsed JSON.
    let mut patch = Map::new();
    patch.insert("score".into(), json!(25));
    patch.insert("meta".into(), json!({"updated": true}));
    let updated = store
        .update_by_id("records", &Value::String(id.clone()), &patch)
        .await
        .unwrap();
    assert_eq!(updated.affected, 1);
    assert_eq!(updated.data.unwrap()["meta"], json!({"updated": true}));

    // ILike escapes `%` and `_` literally; Like honors raw wildcards; in:[] matches nothing; not_in:[] matches everything.
    let ilike_hit = store
        .find_many(
            "records",
            FindManyOptions {
                conditions: Some(vec![WhereCondition {
                    field: "name".into(),
                    operator: WhereOperator::ILike,
                    value: Some(json!("alpha_100%")),
                }]),
                order_by: Some(vec![OrderBy {
                    field: "score".into(),
                    direction: OrderDirection::Desc,
                }]),
                limit: Some(10),
                offset: None,
                select: Some(vec!["id".into(), "name".into(), "meta".into()]),
            },
        )
        .await
        .unwrap();
    assert_eq!(ilike_hit.len(), 1);
    assert_eq!(ilike_hit[0]["meta"], json!({"updated": true}));

    let ilike_miss = store
        .count(
            "records",
            Some(&[WhereCondition {
                field: "name".into(),
                operator: WhereOperator::ILike,
                value: Some(json!("alphaX100")),
            }]),
        )
        .await
        .unwrap();
    assert_eq!(ilike_miss, 0);

    assert_eq!(
        store
            .count(
                "records",
                Some(&[WhereCondition {
                    field: "id".into(),
                    operator: WhereOperator::In,
                    value: Some(json!([])),
                }]),
            )
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .count(
                "records",
                Some(&[WhereCondition {
                    field: "id".into(),
                    operator: WhereOperator::NotIn,
                    value: Some(json!([])),
                }]),
            )
            .await
            .unwrap(),
        1
    );

    // Unscoped update_many / delete_many are refused.
    assert_eq!(
        store
            .update_many("records", &[], &patch)
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::InvalidParameters
    );
    assert_eq!(
        store.delete_many("records", &[]).await.unwrap_err().kind(),
        ErrorKind::InvalidParameters
    );

    // Ambient transaction rolls back writes executed through DuckDbStore when callback fails.
    let mut tx_row = Map::new();
    tx_row.insert("name".into(), json!("RolledBack"));
    tx_row.insert("score".into(), json!(99));
    let tx_err: Result<(), molecule_api::database::DatabaseError> =
        with_ambient_transaction(db.as_ref(), || async {
            store.create("records", &tx_row).await?;
            Err(molecule_api::database::DatabaseError::new(
                ErrorKind::Query,
                None,
                None,
            ))
        })
        .await;
    assert!(tx_err.is_err());
    assert_eq!(store.count("records", None).await.unwrap(), 1);

    // Lifecycle integration: unbonded returns None; bonded registers readiness check + shutdown hook.
    struct StubLifecycle {
        checks: Mutex<Vec<Check>>,
        hooks: Mutex<Vec<Hook>>,
    }
    impl ProcessLifecycle for StubLifecycle {
        fn phase(&self) -> Phase {
            Phase::Ready
        }
        fn mark_ready(&self) {}
        fn start_draining(&self, _reason: Option<Arc<str>>) {}
        fn begin_request(&self) -> RequestGuard {
            RequestGuard::new(|| {})
        }
        fn in_flight_requests(&self) -> usize {
            0
        }
        fn is_warm(&self) -> bool {
            true
        }
        fn register_readiness_check(&self, check: Check) -> Unregister {
            self.checks.lock().unwrap().push(check);
            Box::new(|| {})
        }
        fn register_liveness_check(&self, _check: Check) -> Unregister {
            Box::new(|| {})
        }
        fn register_warmup_step(&self, _step: Hook) -> Unregister {
            Box::new(|| {})
        }
        fn register_drain_hook(&self, _hook: Hook) -> Unregister {
            Box::new(|| {})
        }
        fn register_shutdown_hook(&self, hook: Hook) -> Unregister {
            self.hooks.lock().unwrap().push(hook);
            Box::new(|| {})
        }
        fn wait_for_requests_to_drain<'life0, 'async_trait>(
            &'life0 self,
            _timeout: Duration,
        ) -> Pin<Box<dyn Future<Output = bool> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { true })
        }
        fn readiness<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = ReadinessReport> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async {
                ReadinessReport {
                    ready: true,
                    state: Phase::Ready,
                    draining: false,
                    in_flight_requests: 0,
                    warm: true,
                    checks: vec![],
                }
            })
        }
        fn liveness<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = LivenessReport> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async {
                LivenessReport {
                    live: true,
                    state: Phase::Ready,
                    uptime_ms: 0,
                    checks: vec![],
                }
            })
        }
        fn run_warmup<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = WarmupReport> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async {
                WarmupReport {
                    ok: true,
                    duration_ms: 0,
                    steps: vec![],
                }
            })
        }
        fn run_drain_hooks<'life0, 'async_trait>(
            &'life0 self,
            _reason: Option<Arc<str>>,
        ) -> Pin<Box<dyn Future<Output = Vec<HookReport>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { vec![] })
        }
        fn run_shutdown_hooks<'life0, 'async_trait>(
            &'life0 self,
            _reason: Option<Arc<str>>,
        ) -> Pin<Box<dyn Future<Output = ShutdownReport> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async {
                ShutdownReport {
                    state: Phase::Stopped,
                    reason: None,
                    duration_ms: 0,
                    in_flight_at_start: 0,
                    hooks: vec![],
                }
            })
        }
    }

    let registry = Registry::default();
    assert!(db.register_lifecycle(&registry).is_none());
    let lifecycle = Arc::new(StubLifecycle {
        checks: Mutex::new(Vec::new()),
        hooks: Mutex::new(Vec::new()),
    });
    registry.bond(PROCESS_LIFECYCLE, lifecycle.clone());
    let _regs = db.register_lifecycle(&registry).unwrap();
    let check_run = lifecycle.checks.lock().unwrap()[0].run.clone();
    assert!(check_run().await.ok);
    assert_eq!(lifecycle.hooks.lock().unwrap()[0].order, 40);
    let shutdown_run = lifecycle.hooks.lock().unwrap()[0].run.clone();
    shutdown_run(None).await.unwrap();
    // Closed database reports not ready on readiness check and rejects new queries.
    assert!(!check_run().await.ok);

    // Reopen persisted file in read-only mode: reads succeed, writes fail.
    let readonly = DuckDb::open_with_options(OpenOptions {
        location: Location::File(db_path),
        read_only: true,
        ..OpenOptions::default()
    })
    .await
    .unwrap();
    let ro_rows = readonly
        .query("SELECT COUNT(*) AS n FROM records", &[])
        .await
        .unwrap();
    assert_eq!(ro_rows.rows[0]["n"], Cell::Integer(1));
    assert!(
        readonly
            .query("INSERT INTO records (id, name) VALUES ('ro', 'fail')", &[])
            .await
            .is_err()
    );
    readonly.close().await;
}
