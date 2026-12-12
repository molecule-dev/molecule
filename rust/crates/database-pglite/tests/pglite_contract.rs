#![cfg(unix)]

use std::{path::PathBuf, time::Duration};

use molecule_api::database::{Cell, Database, ErrorKind, Parameter};
use molecule_api_database_pglite::{Config, Pglite};
use molecule_api_sqlx::FailureReporter;

#[tokio::test]
async fn pglite_rejects_untrusted_engine_paths_before_starting() {
    let result = Pglite::open(
        Config {
            node: PathBuf::from("node"),
            engine_directory: PathBuf::from("private-dependencies"),
            data_directory: None,
            acquire_timeout: Duration::from_secs(1),
        },
        FailureReporter::default(),
    )
    .await;
    assert_eq!(result.err().unwrap().kind(), ErrorKind::InvalidParameters);
}

#[tokio::test]
#[ignore = "requires pinned PGlite and PGlite socket modules"]
async fn pglite_live_sqlx_preserves_savepoints_native_constraints_and_persistent_rows() {
    let node = PathBuf::from(std::env::var_os("MOLECULE_TEST_PGLITE_NODE").unwrap());
    let engine = PathBuf::from(std::env::var_os("MOLECULE_TEST_PGLITE_ENGINE").unwrap());
    let scratch = tempfile::tempdir().unwrap();
    let data = scratch.path().join("rust-pglite-persistence");
    let options = || Config {
        node: node.clone(),
        engine_directory: engine.clone(),
        data_directory: Some(data.clone()),
        acquire_timeout: Duration::from_secs(5),
    };
    let pool = Pglite::open(options(), FailureReporter::default())
        .await
        .unwrap();
    let overlapping = Pglite::open(options(), FailureReporter::default()).await;
    assert_eq!(overlapping.err().unwrap().kind(), ErrorKind::Connection);
    pool.query(
        "CREATE TABLE rust_pglite_parent (id BIGINT PRIMARY KEY)",
        &[],
    )
    .await
    .unwrap();
    pool.query(
        "CREATE TABLE rust_pglite_child (id BIGINT PRIMARY KEY, parent BIGINT REFERENCES rust_pglite_parent(id) ON DELETE CASCADE, label TEXT, active BOOLEAN)",
        &[],
    ).await.unwrap();
    pool.query(
        "CREATE UNIQUE INDEX rust_pglite_active_label ON rust_pglite_child(label) WHERE active",
        &[],
    )
    .await
    .unwrap();
    let mut transaction = pool.begin().await.unwrap();
    transaction
        .query(
            "INSERT INTO rust_pglite_parent VALUES ($1)",
            &[Parameter::Integer(9)],
        )
        .await
        .unwrap();
    transaction
        .query(
            "INSERT INTO rust_pglite_child VALUES (1, 9, $1, true)",
            &[Parameter::Text("rust-open")],
        )
        .await
        .unwrap();
    let mut nested = transaction.begin_nested().await.unwrap();
    nested
        .query(
            "INSERT INTO rust_pglite_child VALUES (2, 9, $1, false)",
            &[Parameter::Text("rust-rolled-back")],
        )
        .await
        .unwrap();
    nested.rollback().await.unwrap();
    transaction.commit().await.unwrap();
    let duplicate = pool
        .query(
            "INSERT INTO rust_pglite_child VALUES (2, 9, 'rust-open', true)",
            &[],
        )
        .await
        .unwrap_err();
    assert_eq!(duplicate.kind(), ErrorKind::UniqueViolation);
    assert_eq!(duplicate.code(), Some("23505"));
    pool.close().await;
    let reopened = Pglite::open(options(), FailureReporter::default())
        .await
        .unwrap();
    let loaded = reopened
        .query("SELECT id, label FROM rust_pglite_child", &[])
        .await
        .unwrap();
    assert_eq!(loaded.rows.len(), 1);
    assert_eq!(loaded.rows[0]["id"], Cell::Integer(1));
    assert_eq!(loaded.rows[0]["label"], Cell::Text("rust-open".into()));
    reopened
        .query("DELETE FROM rust_pglite_parent WHERE id = 9", &[])
        .await
        .unwrap();
    assert!(
        reopened
            .query("SELECT id FROM rust_pglite_child", &[])
            .await
            .unwrap()
            .rows
            .is_empty()
    );
    reopened.close().await;
}

#[tokio::test]
async fn pglite_declares_capabilities_secrets_data_dir_resolution_and_reports_open_failures() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use molecule_api::{
        database::{
            migration::Migrator,
            sql_compatibility::{SqlFeature, SqlSupport},
        },
        secrets::Definitions,
    };
    use molecule_api_database_pglite::{DEFAULT_NODE_DATA_DIR, MEMORY_DATA_DIR, choose_data_dir};
    use molecule_api_sqlx::Operation;

    // Compile-time check that Pglite implements both Database and Migrator.
    fn assert_database_and_migrator<T: Database + Migrator>() {}
    assert_database_and_migrator::<Pglite>();

    // SQL capabilities declare all 3 features as Native.
    let caps = Pglite::sql_capabilities();
    for feature in [
        SqlFeature::FkReferentialAction,
        SqlFeature::PartialIndex,
        SqlFeature::UniquePartialIndex,
    ] {
        assert_eq!(caps[&feature].support, SqlSupport::Native);
    }

    // Secret registration matches TS secrets.ts.
    let definitions = Definitions::default();
    Pglite::register_secrets(&definitions);
    let def = definitions.get("PGLITE_DATA_DIR").unwrap();
    assert!(!def.required);
    assert_eq!(def.example.as_deref(), Some(DEFAULT_NODE_DATA_DIR));
    assert_eq!(
        def.default.as_ref().map(|v| v.expose()),
        Some(DEFAULT_NODE_DATA_DIR)
    );

    // choose_data_dir resolution order.
    assert_eq!(
        choose_data_dir(Some(MEMORY_DATA_DIR), Some("/env")),
        MEMORY_DATA_DIR
    );
    assert_eq!(
        choose_data_dir(Some("   "), Some("/env/dir")),
        DEFAULT_NODE_DATA_DIR
    );
    assert_eq!(choose_data_dir(None, Some("/env/dir")), "/env/dir");
    assert_eq!(choose_data_dir(None, Some("   ")), DEFAULT_NODE_DATA_DIR);
    assert_eq!(choose_data_dir(None, None), DEFAULT_NODE_DATA_DIR);

    // Zero timeout and relative data_directory rejected before spawning.
    let scratch = tempfile::tempdir().unwrap();
    let zero_timeout = Pglite::open(
        Config {
            node: PathBuf::from("/nonexistent-node"),
            engine_directory: scratch.path().to_path_buf(),
            data_directory: None,
            acquire_timeout: Duration::ZERO,
        },
        FailureReporter::default(),
    )
    .await;
    assert_eq!(
        zero_timeout.err().unwrap().kind(),
        ErrorKind::InvalidParameters
    );

    let rel_data = Pglite::open(
        Config {
            node: PathBuf::from("/nonexistent-node"),
            engine_directory: scratch.path().to_path_buf(),
            data_directory: Some(PathBuf::from("relative/data")),
            acquire_timeout: Duration::from_secs(1),
        },
        FailureReporter::default(),
    )
    .await;
    assert_eq!(rel_data.err().unwrap().kind(), ErrorKind::InvalidParameters);

    // Spawn failure on missing binary invokes FailureReporter with Operation::Open
    // AND creates missing parent directory for nested persistent data_directory cleanly.
    let reported = Arc::new(AtomicUsize::new(0));
    let reported_cb = reported.clone();
    let reporter = FailureReporter::new(move |failure| {
        assert_eq!(failure.operation, Operation::Open);
        reported_cb.fetch_add(1, Ordering::Relaxed);
    });
    let nested_dir = scratch.path().join("deep/nested/pglite-data");
    let failed = Pglite::open(
        Config {
            node: PathBuf::from("/nonexistent/molecule-node-bin"),
            engine_directory: scratch.path().to_path_buf(),
            data_directory: Some(nested_dir.clone()),
            acquire_timeout: Duration::from_secs(1),
        },
        reporter,
    )
    .await;
    assert_eq!(failed.err().unwrap().kind(), ErrorKind::Connection);
    assert_eq!(reported.load(Ordering::Relaxed), 1);
    assert!(nested_dir.parent().unwrap().is_dir());
}

#[tokio::test]
async fn pglite_shared_registry_deduplicates_canonical_paths_refcounts_and_waits_for_close() {
    use std::os::unix::fs::symlink;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use molecule_api::{
        analytics::{ANALYTICS, Analytics, AnalyticsError, BondFailures, Event, PageView, User},
        bond::Registry,
    };
    use molecule_api_database_pglite::{
        InstanceRegistry, bond_failure_reporter, registry::canonicalize_data_dir,
    };
    use molecule_api_sqlx::Operation;
    use tokio::sync::{Barrier, Notify};

    let scratch = tempfile::tempdir().unwrap();
    let real_parent = scratch.path().join("real-parent");
    std::fs::create_dir(&real_parent).unwrap();
    let link_parent = scratch.path().join("link-parent");
    symlink(&real_parent, &link_parent).unwrap();

    // Equivalent paths (direct, `/./`, and via symlinked parent) canonicalize to one key.
    let key_a = canonicalize_data_dir(&real_parent.join("app-db"))
        .await
        .unwrap();
    let key_b = canonicalize_data_dir(&real_parent.join(".").join("app-db"))
        .await
        .unwrap();
    let key_c = canonicalize_data_dir(&link_parent.join("app-db"))
        .await
        .unwrap();
    assert_eq!(key_a, key_b);
    assert_eq!(key_a, key_c);
    let canonical = key_a.to_str().unwrap().to_owned();

    let registry = Arc::new(InstanceRegistry::<usize>::new());
    let opens = Arc::new(AtomicUsize::new(0));
    let closes = Arc::new(AtomicUsize::new(0));

    // Concurrent openers on the same canonical directory deduplicate during Opening.
    let gate = Arc::new(Notify::new());
    let started = Arc::new(Barrier::new(2));
    let reg1 = Arc::clone(&registry);
    let key1 = canonical.clone();
    let opens1 = Arc::clone(&opens);
    let gate1 = Arc::clone(&gate);
    let started1 = Arc::clone(&started);
    let first_task = tokio::spawn(async move {
        reg1.acquire(Some(key1), move || async move {
            let id = opens1.fetch_add(1, Ordering::SeqCst) + 1;
            started1.wait().await;
            gate1.notified().await;
            Ok(id)
        })
        .await
    });

    started.wait().await;
    assert!(registry.is_open(&canonical));

    let reg2 = Arc::clone(&registry);
    let key2 = canonical.clone();
    let opens2 = Arc::clone(&opens);
    let second_task = tokio::spawn(async move {
        reg2.acquire(Some(key2), move || async move {
            let id = opens2.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(id)
        })
        .await
    });
    tokio::task::yield_now().await;
    gate.notify_waiters();

    let lease_a = first_task.await.unwrap().unwrap();
    let lease_b = second_task.await.unwrap().unwrap();
    assert_eq!(opens.load(Ordering::SeqCst), 1);
    assert_eq!(*lease_a.get().as_ref(), 1);
    assert_eq!(*lease_b.get().as_ref(), 1);
    assert_eq!(lease_a.refs_at_acquire(), 1);
    assert_eq!(lease_b.refs_at_acquire(), 2);
    assert_eq!(registry.active_refs(&canonical), 2);
    assert_eq!(registry.open_count(), 1);

    // Exclusive acquire rejects an already-open directory, while join_if_open increments refs.
    let excl_err = registry
        .acquire_exclusive(Some(canonical.clone()), || async { Ok(99) })
        .await;
    assert_eq!(excl_err.err().unwrap().kind(), ErrorKind::Connection);
    let joined = registry.join_if_open(&canonical).unwrap();
    assert_eq!(joined.refs_at_acquire(), 3);
    assert_eq!(registry.active_refs(&canonical), 3);

    // Releasing non-final references decrements refs without running close; duplicate release is idempotent.
    let closes_j = Arc::clone(&closes);
    assert!(
        joined
            .release(|_| async move {
                closes_j.fetch_add(1, Ordering::SeqCst);
            })
            .await
            .is_none()
    );
    assert!(joined.release(|_| async {}).await.is_none());
    assert_eq!(registry.active_refs(&canonical), 2);
    assert_eq!(closes.load(Ordering::SeqCst), 0);

    assert!(lease_b.release(|_| async {}).await.is_none());
    assert_eq!(registry.active_refs(&canonical), 1);

    // Final release enters Closing; a concurrent reopener waits until async close completes.
    let close_started = Arc::new(Barrier::new(2));
    let close_gate = Arc::new(Notify::new());
    let cs = Arc::clone(&close_started);
    let cg = Arc::clone(&close_gate);
    let closes_final = Arc::clone(&closes);
    let close_task = tokio::spawn(async move {
        lease_a
            .release(|_| async move {
                cs.wait().await;
                cg.notified().await;
                closes_final.fetch_add(1, Ordering::SeqCst);
            })
            .await
    });

    close_started.wait().await;
    let reg3 = Arc::clone(&registry);
    let key3 = canonical.clone();
    let opens3 = Arc::clone(&opens);
    let closes_seen = Arc::clone(&closes);
    let reopen_task = tokio::spawn(async move {
        reg3.acquire(Some(key3), move || async move {
            // Reopen must not start before the previous close completed.
            assert_eq!(closes_seen.load(Ordering::SeqCst), 1);
            Ok(opens3.fetch_add(1, Ordering::SeqCst) + 1)
        })
        .await
    });
    tokio::task::yield_now().await;
    assert_eq!(opens.load(Ordering::SeqCst), 1);
    close_gate.notify_waiters();

    assert!(close_task.await.unwrap().is_some());
    let lease_c = reopen_task.await.unwrap().unwrap();
    assert_eq!(*lease_c.get().as_ref(), 2);
    assert_eq!(opens.load(Ordering::SeqCst), 2);
    assert!(lease_c.release(|_| async {}).await.is_some());
    assert_eq!(registry.open_count(), 0);

    // Failed open cleans up Slot::Opening so a subsequent retry succeeds.
    let fail_key = scratch.path().join("retry-db").to_str().unwrap().to_owned();
    let failed_open = registry
        .acquire(Some(fail_key.clone()), || async {
            Err(molecule_api::database::DatabaseError::new(
                ErrorKind::Connection,
                None,
                None,
            ))
        })
        .await;
    assert_eq!(failed_open.err().unwrap().kind(), ErrorKind::Connection);
    assert!(!registry.is_open(&fail_key));
    let retried = registry
        .acquire(Some(fail_key.clone()), || async { Ok(7) })
        .await
        .unwrap();
    assert_eq!(*retried.get().as_ref(), 7);
    retried.release(|_| async {}).await;

    // In-memory instances (key = None) are never shared across handles.
    let mem_a = registry.acquire(None, || async { Ok(101) }).await.unwrap();
    let mem_b = registry.acquire(None, || async { Ok(102) }).await.unwrap();
    assert_eq!(*mem_a.get().as_ref(), 101);
    assert_eq!(*mem_b.get().as_ref(), 102);
    assert_eq!(mem_a.refs_at_acquire(), 1);
    assert_eq!(mem_b.refs_at_acquire(), 1);
    assert_eq!(registry.open_count(), 0);
    assert!(mem_a.release(|_| async {}).await.is_some());
    assert!(mem_b.release(|_| async {}).await.is_some());

    // bond_failure_reporter emits redacted `bond.failure` events under bond `database-pglite`.
    struct CaptureAnalytics {
        events: tokio::sync::Mutex<Vec<Event>>,
        seen: Notify,
    }
    #[async_trait::async_trait]
    impl Analytics for CaptureAnalytics {
        async fn identify(&self, _user: User) -> Result<(), AnalyticsError> {
            Ok(())
        }
        async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
            self.events.lock().await.push(event);
            self.seen.notify_one();
            Ok(())
        }
        async fn page(&self, _page: PageView) -> Result<(), AnalyticsError> {
            Ok(())
        }
    }

    let app_registry = Arc::new(Registry::default());
    let analytics = Arc::new(CaptureAnalytics {
        events: tokio::sync::Mutex::new(Vec::new()),
        seen: Notify::new(),
    });
    app_registry
        .register(ANALYTICS, analytics.clone() as Arc<dyn Analytics>)
        .unwrap();
    let failures = Arc::new(BondFailures::attached(&app_registry));
    let reporter = bond_failure_reporter(failures);
    reporter.record(
        Operation::Query,
        ErrorKind::UniqueViolation,
        Some("23505".into()),
    );
    tokio::time::timeout(Duration::from_secs(2), analytics.seen.notified())
        .await
        .unwrap();
    let recorded = analytics.events.lock().await;
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].name, "bond.failure");
    let props = recorded[0].properties.as_ref().unwrap();
    assert_eq!(props["bond"], "database-pglite");
    assert_eq!(props["operation"], "query");
    assert_eq!(props["errorName"], "UniqueViolation");
}

#[tokio::test]
async fn pglite_exec_splits_postgres_statements_joins_ambient_tx_and_guards_transactions() {
    use std::{
        collections::BTreeMap,
        future::Future,
        pin::Pin,
        sync::{
            Arc, Mutex as StdMutex,
            atomic::{AtomicUsize, Ordering},
        },
    };

    use molecule_api::database::{
        Connection, DatabaseError, DatabaseFuture, QueryResult, SqlDialect, Transaction,
        with_ambient_transaction,
    };
    use molecule_api_database_pglite::{exec_sql, split_sql_statements};

    // PostgreSQL lexer-aware splitting: quotes, escape strings, dollar tags, nested block comments.
    let complex_sql = r#"
        -- leading; comment
        CREATE TABLE items (id INT, note TEXT DEFAULT 'a;b''c', esc TEXT DEFAULT E'x\';y');
        /* outer /* nested ; comment */ still comment */
        CREATE FUNCTION "semi;fn"() RETURNS TEXT LANGUAGE sql AS $$ SELECT 'one;two'; $$;
        CREATE FUNCTION tag_fn() RETURNS TEXT LANGUAGE sql AS $fn$ SELECT $$nested;semi$$; $fn$;
        INSERT INTO items VALUES (1, 'ok', 'ok');
        -- trailing comment only;
    "#;
    let parts = split_sql_statements(complex_sql);
    assert_eq!(parts.len(), 4);
    assert!(parts[0].contains("CREATE TABLE items"));
    assert!(parts[1].contains("CREATE FUNCTION \"semi;fn\""));
    assert!(parts[2].contains("$fn$ SELECT $$nested;semi$$; $fn$"));
    assert_eq!(parts[3], "INSERT INTO items VALUES (1, 'ok', 'ok')");
    assert!(split_sql_statements("   -- just comments\n /* empty */ ; ; ").is_empty());

    #[derive(Default)]
    struct MockLog {
        executed: StdMutex<Vec<String>>,
        connects: AtomicUsize,
        begins: AtomicUsize,
        commits: AtomicUsize,
        rollbacks: AtomicUsize,
        fail_on: StdMutex<Option<String>>,
    }

    struct MockDb {
        log: Arc<MockLog>,
    }

    struct MockConn {
        log: Arc<MockLog>,
        prefix: &'static str,
    }

    impl Connection for MockConn {
        fn sql_dialect(&self) -> SqlDialect {
            SqlDialect::Postgres
        }
        fn query<'a>(
            &'a mut self,
            text: &'a str,
            _parameters: &'a [Parameter<'a>],
        ) -> DatabaseFuture<'a, QueryResult> {
            let log = Arc::clone(&self.log);
            let prefix = self.prefix;
            let stmt = text.to_owned();
            Box::pin(async move {
                if log
                    .fail_on
                    .lock()
                    .unwrap()
                    .as_deref()
                    .is_some_and(|needle| stmt.contains(needle))
                {
                    return Err(DatabaseError::new(
                        ErrorKind::Query,
                        Some("42601".into()),
                        None,
                    ));
                }
                log.executed
                    .lock()
                    .unwrap()
                    .push(format!("{prefix}:{stmt}"));
                let mut row = BTreeMap::new();
                row.insert("stmt".into(), Cell::Text(stmt));
                Ok(QueryResult {
                    rows: vec![row],
                    row_count: Some(1),
                    fields: Vec::new(),
                })
            })
        }
    }

    struct MockTx {
        conn: MockConn,
    }

    impl Connection for MockTx {
        fn sql_dialect(&self) -> SqlDialect {
            SqlDialect::Postgres
        }
        fn query<'a>(
            &'a mut self,
            text: &'a str,
            parameters: &'a [Parameter<'a>],
        ) -> DatabaseFuture<'a, QueryResult> {
            self.conn.query(text, parameters)
        }
    }

    impl Transaction for MockTx {
        fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn Transaction + '_>> {
            Box::pin(async { Err(DatabaseError::new(ErrorKind::Query, None, None)) })
        }
        fn commit<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
        where
            Self: 'a,
        {
            let log = Arc::clone(&self.conn.log);
            Box::pin(async move {
                log.commits.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        }
        fn rollback<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
        where
            Self: 'a,
        {
            let log = Arc::clone(&self.conn.log);
            Box::pin(async move {
                log.rollbacks.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        }
    }

    impl Database for MockDb {
        fn sql_dialect(&self) -> SqlDialect {
            SqlDialect::Postgres
        }
        fn query<'a>(
            &'a self,
            text: &'a str,
            _parameters: &'a [Parameter<'a>],
        ) -> DatabaseFuture<'a, QueryResult> {
            let mut conn = MockConn {
                log: Arc::clone(&self.log),
                prefix: "pool",
            };
            let stmt = text.to_owned();
            Box::pin(async move { conn.query(&stmt, &[]).await })
        }
        fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
            let log = Arc::clone(&self.log);
            Box::pin(async move {
                log.connects.fetch_add(1, Ordering::SeqCst);
                Ok(Box::new(MockConn {
                    log,
                    prefix: "conn",
                }) as Box<dyn Connection>)
            })
        }
        fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
            let log = Arc::clone(&self.log);
            Box::pin(async move {
                log.begins.fetch_add(1, Ordering::SeqCst);
                Ok(Box::new(MockTx {
                    conn: MockConn { log, prefix: "tx" },
                }) as Box<dyn Transaction>)
            })
        }
        fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
            Box::pin(async {})
        }
    }

    let log = Arc::new(MockLog::default());
    let db = MockDb {
        log: Arc::clone(&log),
    };

    // Standalone multi-statement exec checks out ONE connection and returns the final statement's result.
    let res = exec_sql(
        &db,
        "CREATE TABLE a(id INT); INSERT INTO a VALUES (1); SELECT 42;",
    )
    .await
    .unwrap();
    assert_eq!(log.connects.load(Ordering::SeqCst), 1);
    assert_eq!(res.rows[0]["stmt"], Cell::Text("SELECT 42".into()));
    assert_eq!(
        *log.executed.lock().unwrap(),
        vec![
            "conn:CREATE TABLE a(id INT)",
            "conn:INSERT INTO a VALUES (1)",
            "conn:SELECT 42",
        ]
    );

    // Clean outer BEGIN ... COMMIT runs through begin()/commit().
    log.executed.lock().unwrap().clear();
    let tx_res = exec_sql(
        &db,
        "BEGIN; INSERT INTO a VALUES (2); INSERT INTO a VALUES (3); COMMIT;",
    )
    .await
    .unwrap();
    assert_eq!(log.begins.load(Ordering::SeqCst), 1);
    assert_eq!(log.commits.load(Ordering::SeqCst), 1);
    assert_eq!(
        tx_res.rows[0]["stmt"],
        Cell::Text("INSERT INTO a VALUES (3)".into())
    );

    // Error inside outer BEGIN ... COMMIT rolls back cleanly.
    *log.fail_on.lock().unwrap() = Some("BOOM".into());
    let err = exec_sql(&db, "BEGIN; INSERT INTO a VALUES (4); BOOM; COMMIT;")
        .await
        .unwrap_err();
    assert_eq!(err.kind(), ErrorKind::Query);
    assert_eq!(log.rollbacks.load(Ordering::SeqCst), 1);
    *log.fail_on.lock().unwrap() = None;

    // Unclosed BEGIN is refused without touching the connection.
    let unclosed = exec_sql(&db, "BEGIN; INSERT INTO a VALUES (5);")
        .await
        .unwrap_err();
    assert_eq!(unclosed.kind(), ErrorKind::InvalidParameters);

    // Inside with_ambient_transaction, exec_sql joins the active transaction (0 extra connects/begins).
    log.executed.lock().unwrap().clear();
    let connects_before = log.connects.load(Ordering::SeqCst);
    let begins_before = log.begins.load(Ordering::SeqCst);
    with_ambient_transaction(&db, || async {
        exec_sql(&db, "INSERT INTO a VALUES (6); INSERT INTO a VALUES (7);").await?;
        Ok::<_, DatabaseError>(())
    })
    .await
    .unwrap();
    assert_eq!(log.connects.load(Ordering::SeqCst), connects_before);
    assert_eq!(log.begins.load(Ordering::SeqCst), begins_before + 1);
    assert_eq!(
        *log.executed.lock().unwrap(),
        vec!["tx:INSERT INTO a VALUES (6)", "tx:INSERT INTO a VALUES (7)",]
    );
}
