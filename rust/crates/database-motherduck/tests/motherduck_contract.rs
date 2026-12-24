use std::path::PathBuf;

use molecule_api::database::ErrorKind;
use molecule_api_database_motherduck::{Config, DatabaseName};

#[test]
fn motherduck_names_do_not_accept_options_or_local_paths() {
    assert_eq!(
        DatabaseName::new("MD:rust-sandbox").unwrap().as_str(),
        "rust-sandbox"
    );
    assert_eq!(
        DatabaseName::new("warehouse_2026").unwrap().as_str(),
        "warehouse_2026"
    );
    for value in [
        "",
        "md:",
        "md:other?motherduck_token=fixture",
        "md:../local",
        "/etc/file",
        "md:unit'--",
        "md:two databases",
    ] {
        assert_eq!(
            DatabaseName::new(value).unwrap_err().kind(),
            ErrorKind::InvalidParameters
        );
    }
}

#[test]
fn motherduck_rejects_invalid_configuration_before_connection() {
    for (directory, token) in [
        (PathBuf::from("relative-extension-folder"), "fixture"),
        (PathBuf::from("/"), ""),
        (PathBuf::from("/"), "fixture\0invalid"),
    ] {
        let result = Config::new(directory, None, token.to_owned());
        assert!(matches!(result, Err(error) if error.kind() == ErrorKind::InvalidParameters));
    }
}

#[test]
fn motherduck_registers_secrets_capabilities_settings_and_redacts_debug() {
    use std::error::Error as _;

    use molecule_api::{
        database::sql_compatibility::{SqlFeature, SqlSupport},
        secrets::{ConfigNotConfigured, Definitions},
    };
    use molecule_api_database_motherduck::{
        DEFAULT_CONNECTION_STRING, DEFAULT_TOKEN_ENV, choose_connection_string, register_secrets,
        sql_capabilities,
    };

    assert_eq!(DEFAULT_TOKEN_ENV, "MOTHERDUCK_TOKEN");
    assert_eq!(DEFAULT_CONNECTION_STRING, "md:");

    let defs = Definitions::default();
    register_secrets(&defs);
    Config::register_secrets(&defs);
    let token_def = defs.get("MOTHERDUCK_TOKEN").expect("MOTHERDUCK_TOKEN");
    assert!(token_def.required);
    assert!(token_def.help_url.is_some());
    let db_def = defs
        .get("MOTHERDUCK_DATABASE")
        .expect("MOTHERDUCK_DATABASE");
    assert!(!db_def.required);
    assert_eq!(db_def.default.as_ref().map(|v| v.expose()), Some("md:"));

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
        choose_connection_string(Some("md:explicit?session_name=s")),
        "md:explicit?session_name=s"
    );

    let dir = tempfile::tempdir().unwrap();
    let cfg = Config::new(
        dir.path().to_path_buf(),
        Some(DatabaseName::new("md:analytics").unwrap()),
        "secret-motherduck-token".to_owned(),
    )
    .unwrap()
    .with_setting("connection_timeout", "5")
    .unwrap();
    assert_eq!(cfg.connection_string(), "md:analytics");
    assert_eq!(
        cfg.database_name().map(DatabaseName::as_str),
        Some("analytics")
    );
    let debug = format!("{cfg:?}");
    assert!(!debug.contains("secret-motherduck-token"));
    assert!(debug.contains("[REDACTED]"));

    // Reserved security keys cannot be overridden via with_setting.
    for reserved in [
        "enable_external_access",
        "extension_directory",
        "motherduck_token",
        "allowed_directories",
    ] {
        let err = cfg.clone().with_setting(reserved, "true").unwrap_err();
        assert_eq!(err.kind(), ErrorKind::InvalidParameters);
    }

    // Missing token from env carries ConfigNotConfigured (503 config.notConfigured).
    let missing_err = Config::from_env(
        dir.path().to_path_buf(),
        Some("MOLECULE_NONEXISTENT_MD_TOKEN_TEST"),
    );
    if std::env::var("motherduck_token").is_err() {
        let err = missing_err.unwrap_err();
        let source = err
            .source()
            .and_then(|s| s.downcast_ref::<ConfigNotConfigured>())
            .expect("ConfigNotConfigured cause");
        assert_eq!(source.key(), "MOTHERDUCK_TOKEN");
        assert_eq!(source.status_code(), 503);
        assert_eq!(source.error_key(), "config.notConfigured");
    }
}

#[test]
fn motherduck_parses_query_params_and_applies_config_overrides() {
    use std::{collections::BTreeMap, time::Duration};

    use molecule_api_database_motherduck::{
        DEFAULT_ACQUIRE_TIMEOUT, parse_connection_string, validate_setting,
    };

    // Valid md: connection strings with and without database name and query parameters.
    let bare = parse_connection_string("md:").unwrap();
    assert_eq!(bare.database, None);
    assert!(bare.params.is_empty());
    assert_eq!(bare.canonical_connection_string(), "md:");

    let named = parse_connection_string("MD:warehouse_2026").unwrap();
    assert_eq!(
        named.database.as_ref().map(DatabaseName::as_str),
        Some("warehouse_2026")
    );
    assert_eq!(named.canonical_connection_string(), "md:warehouse_2026");

    let with_params = parse_connection_string(
        "md:analytics?session_name=web_01&connection_timeout=15&custom_user_agent=mol%2F1.0",
    )
    .unwrap();
    assert_eq!(
        with_params.database.as_ref().map(DatabaseName::as_str),
        Some("analytics")
    );
    assert_eq!(
        with_params.params.get("session_name").map(String::as_str),
        Some("web_01")
    );
    assert_eq!(
        with_params
            .params
            .get("connection_timeout")
            .map(String::as_str),
        Some("15")
    );
    assert_eq!(
        with_params
            .params
            .get("custom_user_agent")
            .map(String::as_str),
        Some("mol/1.0")
    );

    let default_db_params = parse_connection_string("md:?saas_mode=true").unwrap();
    assert_eq!(default_db_params.database, None);
    assert_eq!(
        default_db_params
            .params
            .get("saas_mode")
            .map(String::as_str),
        Some("true")
    );

    // Malformed, non-md:, duplicate, and reserved security query params are rejected.
    for bad in [
        "",
        "analytics",
        "/etc/passwd",
        "postgres://host/db",
        "md:db#fragment",
        "md:db?",
        "md:db?session_name=a&",
        "md:db?only_key",
        "md:db?=value",
        "md:db?session_name=a&SESSION_NAME=b",
        "md:db?session_name=bad%ZZ",
        "md:db?session_name=null%00byte",
        "md:../escape?session_name=a",
        "md:db?motherduck_token=forbidden",
        "md:db?enable_external_access=true",
        "md:db?extension_directory=/tmp",
        "md:db?allowed_directories=/",
        "md:db?autoinstall_known_extensions=true",
        "md:db?autoload_known_extensions=false",
    ] {
        assert_eq!(
            parse_connection_string(bad).unwrap_err().kind(),
            ErrorKind::InvalidParameters,
            "expected InvalidParameters for {bad}"
        );
    }

    // Config::from_connection_string merges query params with bulk BTreeMap `with_config` overrides.
    let dir = tempfile::tempdir().unwrap();
    let token = ["test", "md", "token", "fixture"].join("-");
    let overrides = BTreeMap::from([
        ("connection_timeout".to_owned(), "25".to_owned()),
        ("dbinstance_inactivity_ttl".to_owned(), "10m".to_owned()),
    ]);
    let cfg = Config::from_connection_string(
        dir.path().to_path_buf(),
        "md:analytics?session_name=api&connection_timeout=5",
        token.clone(),
    )
    .unwrap()
    .with_config(overrides)
    .unwrap()
    .with_acquire_timeout(Duration::from_secs(12))
    .unwrap();
    assert_eq!(cfg.connection_string(), "md:analytics");
    assert_eq!(cfg.acquire_timeout(), Duration::from_secs(12));
    assert_eq!(
        cfg.config().get("session_name").map(String::as_str),
        Some("api")
    );
    assert_eq!(
        cfg.config().get("connection_timeout").map(String::as_str),
        Some("25")
    );
    assert_eq!(
        cfg.config()
            .get("dbinstance_inactivity_ttl")
            .map(String::as_str),
        Some("10m")
    );
    assert_eq!(DEFAULT_ACQUIRE_TIMEOUT, Duration::from_secs(30));

    // Zero timeout and reserved overrides in `with_config` fail with InvalidParameters.
    assert_eq!(
        cfg.clone()
            .with_acquire_timeout(Duration::ZERO)
            .unwrap_err()
            .kind(),
        ErrorKind::InvalidParameters
    );
    assert_eq!(
        cfg.clone()
            .with_config(BTreeMap::from([(
                "enable_external_access".to_owned(),
                "true".to_owned()
            )]))
            .unwrap_err()
            .kind(),
        ErrorKind::InvalidParameters
    );
    assert!(validate_setting("session_name", "ok").is_ok());
    assert!(validate_setting("bad-key", "ok").is_err());

    // Native EngineConfig builds cleanly with valid DuckDB settings applied.
    let duckdb_cfg = Config::new(dir.path().to_path_buf(), None, token)
        .unwrap()
        .with_config(BTreeMap::from([(
            "custom_user_agent".to_owned(),
            "molecule-rust-test".to_owned(),
        )]))
        .unwrap();
    assert!(duckdb_cfg.build_engine_config().is_ok());
}

#[test]
fn motherduck_wires_duckdb_dialect_json_columns_migrator_lifecycle_and_failures() {
    use std::{
        collections::{BTreeMap, BTreeSet},
        future::Future,
        pin::Pin,
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, Ordering},
        },
        task::{Context, Poll, Waker},
    };

    use duckdb::{Connection as DuckConn, params_from_iter};
    use molecule_api::{
        analytics::BondFailures,
        bond::Registry,
        data_store::{DataStoreProvider, FindManyOptions},
        database::{
            Cell, Connection, Database, DatabaseError, DatabaseFuture, Field, Parameter,
            QueryResult, Row, SqlDialect, Transaction,
            migration::{MigrationError, MigrationPlan, Migrator},
            sql_compatibility::SqlFeature,
        },
        process_lifecycle::{
            Check, Hook, HookReport, LifecycleClient, LivenessReport, Phase, ProcessLifecycle,
            ReadinessReport, RequestGuard, ShutdownReport, WarmupReport,
        },
    };
    use molecule_api_database_motherduck::{Motherduck, MotherduckMigrator, parse_json_columns};

    fn block_on<F: Future>(future: F) -> F::Output {
        let mut cx = Context::from_waker(Waker::noop());
        let mut pinned = std::pin::pin!(future);
        loop {
            match pinned.as_mut().poll(&mut cx) {
                Poll::Ready(out) => return out,
                Poll::Pending => std::thread::yield_now(),
            }
        }
    }

    fn run_duck_query(
        conn: &DuckConn,
        sql: &str,
        parameters: &[Parameter<'_>],
    ) -> Result<QueryResult, DatabaseError> {
        let mut stmt = conn
            .prepare(sql)
            .map_err(|err| DatabaseError::new(ErrorKind::Query, None, Some(Box::new(err))))?;
        let values: Vec<duckdb::types::Value> = parameters
            .iter()
            .map(|p| match p {
                Parameter::Null(_) => duckdb::types::Value::Null,
                Parameter::Boolean(v) => duckdb::types::Value::Boolean(*v),
                Parameter::Integer(v) => duckdb::types::Value::BigInt(*v),
                Parameter::Float(v) => duckdb::types::Value::Double(*v),
                Parameter::Text(v) => duckdb::types::Value::Text((*v).to_owned()),
                Parameter::Bytes(v) => duckdb::types::Value::Blob(v.to_vec()),
                Parameter::Uuid(v) => duckdb::types::Value::Text(v.to_string()),
                Parameter::Date(v) => duckdb::types::Value::Text(v.to_string()),
                Parameter::Timestamp(v) => duckdb::types::Value::Text(v.to_rfc3339()),
                Parameter::Json(v) => duckdb::types::Value::Text(v.to_string()),
            })
            .collect();
        let mut rows_iter = stmt
            .query(params_from_iter(values))
            .map_err(|err| DatabaseError::new(ErrorKind::Query, None, Some(Box::new(err))))?;
        let names = rows_iter
            .as_ref()
            .map(|s| s.column_names())
            .unwrap_or_default();
        let mut rows = Vec::new();
        while let Some(row) = rows_iter
            .next()
            .map_err(|err| DatabaseError::new(ErrorKind::Query, None, Some(Box::new(err))))?
        {
            let mut map = Row::new();
            for (idx, name) in names.iter().enumerate() {
                let raw: duckdb::types::Value = row.get(idx).map_err(|err| {
                    DatabaseError::new(ErrorKind::Decode, None, Some(Box::new(err)))
                })?;
                let cell = match raw {
                    duckdb::types::Value::Null => Cell::Null,
                    duckdb::types::Value::Boolean(b) => Cell::Boolean(b),
                    duckdb::types::Value::Int(i) => Cell::Integer(i64::from(i)),
                    duckdb::types::Value::BigInt(i) => Cell::Integer(i),
                    duckdb::types::Value::Double(f) => Cell::Float(f),
                    duckdb::types::Value::Text(s) => Cell::Text(s),
                    duckdb::types::Value::Blob(b) => Cell::Bytes(b),
                    other => Cell::Text(format!("{other:?}")),
                };
                map.insert(name.clone(), cell);
            }
            rows.push(map);
        }
        Ok(QueryResult {
            row_count: Some(rows.len() as u64),
            fields: names
                .into_iter()
                .map(|name| Field {
                    name,
                    data_type_id: None,
                })
                .collect(),
            rows,
        })
    }

    struct SyncDuckDb {
        conn: Arc<Mutex<Option<DuckConn>>>,
        closed: Arc<AtomicBool>,
    }

    struct SyncConn(Arc<Mutex<Option<DuckConn>>>);
    impl Connection for SyncConn {
        fn query<'a>(
            &'a mut self,
            text: &'a str,
            parameters: &'a [Parameter<'a>],
        ) -> DatabaseFuture<'a, QueryResult> {
            let res = {
                let guard = self.0.lock().unwrap();
                match guard.as_ref() {
                    Some(conn) => run_duck_query(conn, text, parameters),
                    None => Err(DatabaseError::new(ErrorKind::Connection, None, None)),
                }
            };
            Box::pin(std::future::ready(res))
        }
    }

    struct SyncTx(Arc<Mutex<Option<DuckConn>>>);
    impl Connection for SyncTx {
        fn query<'a>(
            &'a mut self,
            text: &'a str,
            parameters: &'a [Parameter<'a>],
        ) -> DatabaseFuture<'a, QueryResult> {
            let res = {
                let guard = self.0.lock().unwrap();
                match guard.as_ref() {
                    Some(conn) => run_duck_query(conn, text, parameters),
                    None => Err(DatabaseError::new(ErrorKind::Connection, None, None)),
                }
            };
            Box::pin(std::future::ready(res))
        }
    }
    impl Transaction for SyncTx {
        fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn Transaction + '_>> {
            Box::pin(std::future::ready(Err(DatabaseError::new(
                ErrorKind::Query,
                None,
                None,
            ))))
        }
        fn commit<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
        where
            Self: 'a,
        {
            let res = {
                let guard = self.0.lock().unwrap();
                match guard.as_ref() {
                    Some(conn) => conn.execute_batch("COMMIT").map_err(|err| {
                        DatabaseError::new(ErrorKind::Query, None, Some(Box::new(err)))
                    }),
                    None => Err(DatabaseError::new(ErrorKind::Connection, None, None)),
                }
            };
            Box::pin(std::future::ready(res))
        }
        fn rollback<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
        where
            Self: 'a,
        {
            let res = {
                let guard = self.0.lock().unwrap();
                match guard.as_ref() {
                    Some(conn) => conn.execute_batch("ROLLBACK").map_err(|err| {
                        DatabaseError::new(ErrorKind::Query, None, Some(Box::new(err)))
                    }),
                    None => Err(DatabaseError::new(ErrorKind::Connection, None, None)),
                }
            };
            Box::pin(std::future::ready(res))
        }
    }

    impl Database for SyncDuckDb {
        fn query<'a>(
            &'a self,
            text: &'a str,
            parameters: &'a [Parameter<'a>],
        ) -> DatabaseFuture<'a, QueryResult> {
            let res = {
                let guard = self.conn.lock().unwrap();
                match guard.as_ref() {
                    Some(conn) => run_duck_query(conn, text, parameters),
                    None => Err(DatabaseError::new(ErrorKind::Connection, None, None)),
                }
            };
            Box::pin(std::future::ready(res))
        }
        fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
            Box::pin(std::future::ready(Ok(
                Box::new(SyncConn(Arc::clone(&self.conn))) as Box<dyn Connection>,
            )))
        }
        fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
            let res = {
                let guard = self.conn.lock().unwrap();
                match guard.as_ref() {
                    Some(conn) => conn
                        .execute_batch("BEGIN TRANSACTION")
                        .map(|()| Box::new(SyncTx(Arc::clone(&self.conn))) as Box<dyn Transaction>)
                        .map_err(|err| {
                            DatabaseError::new(ErrorKind::Query, None, Some(Box::new(err)))
                        }),
                    None => Err(DatabaseError::new(ErrorKind::Connection, None, None)),
                }
            };
            Box::pin(std::future::ready(res))
        }
        fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
            self.closed.store(true, Ordering::SeqCst);
            let _ = self.conn.lock().unwrap().take();
            Box::pin(std::future::ready(()))
        }
    }

    let closed = Arc::new(AtomicBool::new(false));
    let backing = Arc::new(SyncDuckDb {
        conn: Arc::new(Mutex::new(Some(DuckConn::open_in_memory().unwrap()))),
        closed: Arc::clone(&closed),
    });
    let app_registry = Arc::new(Registry::default());
    let failures = Arc::new(BondFailures::attached(&app_registry));
    let pool = Arc::new(Motherduck::from_database(backing).with_failure_tracking(failures));

    // 1. SqlDialect::DuckDb is reported on the pool, Connection, and Transaction.
    assert_eq!(pool.sql_dialect(), SqlDialect::DuckDb);
    let conn = block_on(pool.connect()).unwrap();
    assert_eq!(conn.sql_dialect(), SqlDialect::DuckDb);
    drop(conn);
    let tx = block_on(pool.begin()).unwrap();
    assert_eq!(tx.sql_dialect(), SqlDialect::DuckDb);
    block_on(tx.rollback()).unwrap();

    // 2. Migrations apply Postgres-dialect DDL, translate partial indexes, track ledger, and reject FK cascades.
    let plan = MigrationPlan::embedded(
        "motherduck-test",
        [(
            "0001_events.sql",
            "CREATE TABLE events (id VARCHAR PRIMARY KEY, active BOOLEAN NOT NULL, meta JSON);\n\
             CREATE UNIQUE INDEX events_active_id ON events (id) WHERE active;",
        )],
    )
    .unwrap();
    let first = block_on(pool.migrate(&plan)).unwrap();
    assert_eq!(first.applied, vec!["0001_events.sql"]);
    assert!(first.skipped.is_empty());

    let migrator: MotherduckMigrator = pool.migrator();
    let second = block_on(migrator.migrate(&plan)).unwrap();
    assert!(second.applied.is_empty());
    assert_eq!(second.skipped, vec!["0001_events.sql"]);

    let cascade_plan = MigrationPlan::embedded(
        "motherduck-test",
        [(
            "0002_cascade.sql",
            "CREATE TABLE children (id VARCHAR PRIMARY KEY, event_id VARCHAR REFERENCES events(id) ON DELETE CASCADE);",
        )],
    )
    .unwrap();
    let cascade_err = block_on(pool.migrate(&cascade_plan)).unwrap_err();
    assert!(matches!(
        cascade_err,
        MigrationError::UnsupportedSql {
            feature: SqlFeature::FkReferentialAction,
            ..
        }
    ));

    // 3. DuckDB JSON-column parsing works both via query_with_json_columns and Motherduck::store().
    block_on(pool.query(
        "INSERT INTO events (id, active, meta) VALUES (?, ?, ?)",
        &[
            Parameter::Text("ev-1"),
            Parameter::Boolean(true),
            Parameter::Text(r#"{"role":"admin","tags":[1,2]}"#),
        ],
    ))
    .unwrap();

    let raw = block_on(pool.query(
        "SELECT id, meta FROM events WHERE id = ?",
        &[Parameter::Text("ev-1")],
    ))
    .unwrap();
    assert!(matches!(raw.rows[0].get("meta"), Some(Cell::Text(_))));

    let json_cols = block_on(pool.json_columns_for_table("events")).unwrap();
    assert!(json_cols.contains("meta"));
    let parsed = block_on(pool.query_with_json_columns(
        "SELECT id, meta FROM events WHERE id = ?",
        &[Parameter::Text("ev-1")],
        &json_cols,
    ))
    .unwrap();
    match parsed.rows[0].get("meta") {
        Some(Cell::Json(val)) => {
            assert_eq!(val["role"], "admin");
            assert_eq!(val["tags"][1], 2);
        }
        other => panic!("expected parsed Cell::Json, got {other:?}"),
    }

    // Malformed JSON strings stay preserved as Cell::Text.
    let mut bad_rows = vec![BTreeMap::from([(
        "meta".to_owned(),
        Cell::Text("not-json".to_owned()),
    )])];
    parse_json_columns(&mut bad_rows, &BTreeSet::from(["meta".to_owned()]));
    assert_eq!(bad_rows[0]["meta"], Cell::Text("not-json".to_owned()));

    let store = pool.store();
    let rows = block_on(store.find_many("events", FindManyOptions::default())).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["meta"]["role"], "admin");

    // 4. Lifecycle hooks register deferred, flush into ProcessLifecycle, probe readiness, and close on shutdown.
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
        fn register_readiness_check(&self, check: Check) -> Box<dyn FnOnce() + Send> {
            self.checks.lock().unwrap().push(check);
            Box::new(|| {})
        }
        fn register_liveness_check(&self, _check: Check) -> Box<dyn FnOnce() + Send> {
            Box::new(|| {})
        }
        fn register_warmup_step(&self, _hook: Hook) -> Box<dyn FnOnce() + Send> {
            Box::new(|| {})
        }
        fn register_drain_hook(&self, _hook: Hook) -> Box<dyn FnOnce() + Send> {
            Box::new(|| {})
        }
        fn register_shutdown_hook(&self, hook: Hook) -> Box<dyn FnOnce() + Send> {
            self.hooks.lock().unwrap().push(hook);
            Box::new(|| {})
        }
        fn wait_for_requests_to_drain<'life0, 'async_trait>(
            &'life0 self,
            _timeout: std::time::Duration,
        ) -> Pin<Box<dyn Future<Output = bool> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(std::future::ready(true))
        }
        fn readiness<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = ReadinessReport> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(std::future::ready(ReadinessReport {
                ready: true,
                state: Phase::Ready,
                draining: false,
                warm: true,
                in_flight_requests: 0,
                checks: Vec::new(),
            }))
        }
        fn liveness<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = LivenessReport> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(std::future::ready(LivenessReport {
                live: true,
                state: Phase::Ready,
                uptime_ms: 0,
                checks: Vec::new(),
            }))
        }
        fn run_warmup<'life0, 'async_trait>(
            &'life0 self,
        ) -> Pin<Box<dyn Future<Output = WarmupReport> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(std::future::ready(WarmupReport {
                ok: true,
                duration_ms: 0,
                steps: Vec::new(),
            }))
        }
        fn run_drain_hooks<'life0, 'async_trait>(
            &'life0 self,
            _reason: Option<Arc<str>>,
        ) -> Pin<Box<dyn Future<Output = Vec<HookReport>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(std::future::ready(Vec::new()))
        }
        fn run_shutdown_hooks<'life0, 'async_trait>(
            &'life0 self,
            _reason: Option<Arc<str>>,
        ) -> Pin<Box<dyn Future<Output = ShutdownReport> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(std::future::ready(ShutdownReport {
                state: Phase::Stopped,
                reason: None,
                duration_ms: 0,
                in_flight_at_start: 0,
                hooks: Vec::new(),
            }))
        }
    }

    assert!(pool.register_lifecycle(&app_registry).is_none());
    let _handles = pool.register_lifecycle_deferred(&app_registry);
    let stub_lifecycle = Arc::new(StubLifecycle {
        checks: Mutex::new(Vec::new()),
        hooks: Mutex::new(Vec::new()),
    });
    LifecycleClient::new(&app_registry)
        .set_provider(stub_lifecycle.clone() as Arc<dyn ProcessLifecycle>)
        .unwrap();

    let check = stub_lifecycle.checks.lock().unwrap().pop().unwrap();
    assert_eq!(check.name, "database");
    assert!(check.critical);
    assert!(block_on((check.run)()).ok);

    let hook = stub_lifecycle.hooks.lock().unwrap().pop().unwrap();
    assert_eq!(hook.name, "database-pool");
    assert_eq!(hook.order, 40);
    assert!(!closed.load(Ordering::SeqCst));
    block_on((hook.run)(None)).unwrap();
    assert!(closed.load(Ordering::SeqCst));
    assert!(!block_on((check.run)()).ok);
    assert!(pool.register_lifecycle(&app_registry).is_some());
}
