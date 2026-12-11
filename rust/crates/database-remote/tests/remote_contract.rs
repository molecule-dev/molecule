use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use molecule_api_database_remote::{
    DEFAULT_MAX_ROWS, DEFAULT_POOL_SIZE, DEFAULT_TIMEOUT_MS, RemoteDbError, RemoteDbType,
    RunQueryOptions, ServerEngine, SqliteRemote, SqliteRoots, TargetOptions, is_mutating,
    parse_mysql_database, server_target_with_addresses,
};

#[test]
fn remote_server_target_enforces_ssrf_url_firewall_and_error_codes() {
    // All 10 error codes match TypeScript RemoteDbErrorCode.
    for (err, expected) in [
        (RemoteDbError::ConnectionFailed, "connection-failed"),
        (RemoteDbError::DriverNotInstalled, "driver-not-installed"),
        (RemoteDbError::InvalidConfig, "invalid-config"),
        (RemoteDbError::NotConnected, "not-connected"),
        (RemoteDbError::QueryFailed, "query-failed"),
        (RemoteDbError::ReadonlyViolation, "readonly-violation"),
        (RemoteDbError::RefusedTarget, "refused-target"),
        (RemoteDbError::TableNotFound, "table-not-found"),
        (RemoteDbError::Timeout, "timeout"),
        (RemoteDbError::UnsupportedType, "unsupported-type"),
    ] {
        assert_eq!(err.code(), expected);
    }

    assert_eq!(DEFAULT_TIMEOUT_MS, 30_000);
    assert_eq!(DEFAULT_MAX_ROWS, 1_000);
    assert_eq!(DEFAULT_POOL_SIZE, 4);
    let defaults = RunQueryOptions::default();
    assert_eq!(defaults.timeout_ms, DEFAULT_TIMEOUT_MS);
    assert_eq!(defaults.max_rows, DEFAULT_MAX_ROWS);

    assert_eq!(
        parse_mysql_database("mysql://user:pass@db.example.test:3306/app_db").unwrap(),
        "app_db"
    );
    assert_eq!(
        parse_mysql_database("mysql://user:pass@db.example.test:3306/"),
        Err(RemoteDbError::InvalidConfig)
    );

    let public_v4 = IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34));
    let public_v6 = IpAddr::V6("2606:2800:220:1:248:1893:25c8:1946".parse().unwrap());

    // Valid PostgreSQL & MySQL targets with public IPs preserve original hostname and whitelisted params.
    let pg = server_target_with_addresses(
        "postgresql://alice:s3cr%40t@db.example.test:5433/prod?sslmode=verify-full",
        ServerEngine::Postgresql,
        vec![public_v4],
        TargetOptions::default(),
    )
    .unwrap();
    assert_eq!(pg.host, "db.example.test");
    assert_eq!(pg.port, 5433);
    assert_eq!(pg.database, "prod");
    assert_eq!(pg.username.as_deref(), Some("alice"));
    assert_eq!(pg.password.as_deref(), Some("s3cr@t"));
    assert_eq!(
        pg.query_params.get("sslmode").map(String::as_str),
        Some("verify-full")
    );
    assert_eq!(pg.resolved_addresses[0].ip(), public_v4);

    let mysql = server_target_with_addresses(
        "mysql://bob@db.example.test/shop?ssl-mode=REQUIRED",
        ServerEngine::Mysql,
        vec![public_v6],
        TargetOptions::default(),
    )
    .unwrap();
    assert_eq!(mysql.port, 3306);
    assert_eq!(mysql.database, "shop");

    // Private, loopback, link-local, CGNAT, ULA, and IPv4-mapped IPv6 addresses are refused by default.
    for blocked in [
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
        IpAddr::V4(Ipv4Addr::new(172, 16, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1)),
        IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(0, 0, 0, 0)),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
        IpAddr::V6("fc00::1".parse().unwrap()),
        IpAddr::V6("fe80::1".parse().unwrap()),
        IpAddr::V6("::ffff:127.0.0.1".parse().unwrap()),
    ] {
        assert_eq!(
            server_target_with_addresses(
                "postgres://u@db.example.test/app",
                ServerEngine::Postgresql,
                vec![blocked],
                TargetOptions::default(),
            ),
            Err(RemoteDbError::RefusedTarget),
            "expected {blocked} to be refused"
        );
        // Mixed public + private DNS answer must ALSO be refused.
        assert_eq!(
            server_target_with_addresses(
                "postgres://u@db.example.test/app",
                ServerEngine::Postgresql,
                vec![public_v4, blocked],
                TargetOptions::default(),
            ),
            Err(RemoteDbError::RefusedTarget),
            "expected mixed answer with {blocked} to be refused"
        );
        // Explicit allow_private_networks opt-in permits private addresses.
        assert!(
            server_target_with_addresses(
                "postgres://u@db.example.test/app",
                ServerEngine::Postgresql,
                vec![blocked],
                TargetOptions {
                    allow_private_networks: true,
                },
            )
            .is_ok()
        );
    }

    // Scheme mismatches, Unix sockets, multi-host, smuggling, disallowed & duplicate query params refused.
    for (engine, bad_url) in [
        (ServerEngine::Postgresql, "mysql://u@db.example.test/app"),
        (ServerEngine::Mysql, "postgres://u@db.example.test/app"),
        (ServerEngine::Postgresql, "file:///etc/passwd"),
        (ServerEngine::Postgresql, "postgres:///localdb"),
        (
            ServerEngine::Postgresql,
            "postgres://u@a.example.test,b.example.test/app",
        ),
        (
            ServerEngine::Postgresql,
            "postgres://u@db%2eexample.test/app",
        ),
        (
            ServerEngine::Postgresql,
            "postgres://u@db.example.test/app%2fother",
        ),
        (
            ServerEngine::Postgresql,
            "postgres://u@db.example.test/app?host=/var/run/postgresql",
        ),
        (
            ServerEngine::Postgresql,
            "postgres://u@db.example.test/app?sslkey=/etc/key",
        ),
        (
            ServerEngine::Postgresql,
            "postgres://u@db.example.test/app?sslcert=/etc/cert",
        ),
        (
            ServerEngine::Postgresql,
            "postgres://u@db.example.test/app?options=-c%20x=1",
        ),
        (
            ServerEngine::Postgresql,
            "postgres://u@db.example.test/app?sslmode=verify-full&sslmode=disable",
        ),
        (
            ServerEngine::Mysql,
            "mysql://u@db.example.test/app?socketPath=/tmp/mysql.sock",
        ),
        (
            ServerEngine::Mysql,
            "mysql://u@db.example.test/app?localInfile=true",
        ),
        (
            ServerEngine::Mysql,
            "mysql://u@db.example.test/app?multipleStatements=true",
        ),
    ] {
        assert_eq!(
            server_target_with_addresses(
                bad_url,
                engine,
                vec![public_v4],
                TargetOptions::default()
            ),
            Err(RemoteDbError::RefusedTarget),
            "expected {bad_url} to be refused"
        );
    }
}

#[tokio::test]
async fn remote_is_mutating_and_sqlite_roots_edge_cases() {
    // Read-only queries allowed (including leading comments and nested block comments).
    for read in [
        "SELECT 1",
        "  -- comment\n  SELECT 'DELETE FROM users'",
        "/* outer /* nested */ comment */ WITH cte AS (SELECT 1) SELECT * FROM cte",
        "EXPLAIN SELECT * FROM users",
        "SHOW TABLES",
        "DESCRIBE users",
        "DESC users",
        "PRAGMA table_list",
        "PRAGMA journal_mode",
        "VALUES (1, 2)",
        "TABLE users",
    ] {
        assert!(!is_mutating(read), "expected read-only: {read}");
    }

    // All 26 mutating verbs plus CTE mutations, EXPLAIN ANALYZE, SELECT INTO, and PRAGMA assignment.
    for write in [
        "INSERT INTO t VALUES (1)",
        "UPDATE t SET a = 1",
        "DELETE FROM t",
        "DROP TABLE t",
        "ALTER TABLE t ADD COLUMN x INT",
        "CREATE TABLE t (id INT)",
        "TRUNCATE TABLE t",
        "REPLACE INTO t VALUES (1)",
        "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE",
        "GRANT SELECT ON t TO u",
        "REVOKE SELECT ON t FROM u",
        "VACUUM",
        "REINDEX TABLE t",
        "CLUSTER t",
        "CALL my_proc()",
        "DO $$ BEGIN END $$",
        "LOCK TABLE t",
        "UNLOCK TABLES",
        "ATTACH DATABASE 'x.db' AS x",
        "DETACH DATABASE x",
        "RENAME TABLE a TO b",
        "LOAD DATA INFILE 'f' INTO TABLE t",
        "IMPORT FOREIGN SCHEMA s FROM SERVER srv INTO public",
        "COPY t FROM STDIN",
        "SET statement_timeout = 0",
        "RESET ALL",
        "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
        "EXPLAIN ANALYZE SELECT 1",
        "SELECT * INTO backup_t FROM t",
        "PRAGMA user_version = 9",
    ] {
        assert!(is_mutating(write), "expected mutating: {write}");
    }

    // SqliteRoots handles nested non-existent subdirectories inside a valid root and non-existent roots.
    let dir = tempfile::tempdir().unwrap();
    let nested_root = dir.path().join("future-root");
    let roots = SqliteRoots::new([dir.path(), nested_root.as_path()]).unwrap();
    let nested_db = dir.path().join("sub/dir/new.sqlite");
    let resolved = roots.resolve(&nested_db).unwrap();
    assert!(resolved.ends_with("sub/dir/new.sqlite"));
    assert_eq!(
        roots.resolve(dir.path().join("../outside.sqlite")),
        Err(RemoteDbError::InvalidConfig)
    );

    // Readonly SQLite classifies `DELETE FROM nonexistent` as ReadonlyViolation (not QueryFailed),
    // permits read-only PRAGMAs (page_count, table_list), rejects PRAGMA writes, exposes engine_type,
    // and reports NotConnected after disconnect.
    let remote = SqliteRemote::connect(":memory:", true, &SqliteRoots::default())
        .await
        .unwrap();
    assert_eq!(remote.engine_type(), RemoteDbType::Sqlite);
    assert!(remote.readonly());
    assert_eq!(
        remote
            .run_query(
                "DELETE FROM nonexistent",
                vec![],
                RunQueryOptions::default()
            )
            .await
            .unwrap_err(),
        RemoteDbError::ReadonlyViolation
    );
    assert_eq!(
        remote
            .run_query(
                "PRAGMA user_version = 7",
                vec![],
                RunQueryOptions::default()
            )
            .await
            .unwrap_err(),
        RemoteDbError::ReadonlyViolation
    );
    let page_count = remote
        .run_query("PRAGMA page_count", vec![], RunQueryOptions::default())
        .await
        .unwrap();
    assert_eq!(page_count.rows.len(), 1);
    let tables = remote
        .run_query("PRAGMA table_list", vec![], RunQueryOptions::default())
        .await
        .unwrap();
    assert!(!tables.columns.is_empty());

    remote.disconnect().await;
    assert_eq!(
        remote.list_schemas().await,
        Err(RemoteDbError::NotConnected)
    );
    assert_eq!(
        remote.list_tables(None).await,
        Err(RemoteDbError::NotConnected)
    );
    assert_eq!(
        remote.describe_table("main", "t").await,
        Err(RemoteDbError::NotConnected)
    );
    assert_eq!(
        remote
            .run_query("SELECT 1", vec![], RunQueryOptions::default())
            .await,
        Err(RemoteDbError::NotConnected)
    );
}

#[tokio::test]
async fn remote_db_trait_and_connect_remote_dispatch_sqlite_postgres_and_mysql() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use molecule_api::database::DatabaseSsl;
    #[cfg(feature = "mysql")]
    use molecule_api_database_remote::MysqlRemote;
    use molecule_api_database_remote::{
        ConnectRemoteHooks, PostgresRemote, QueryColumn, QueryResult, RemoteDb, RemoteDbConfig,
        RemoteQueryResult, RemoteValue, SqliteValue, TableType, connect_remote,
        connect_remote_with_addresses, connect_remote_with_hooks,
    };
    use serde_json::{Map, json};

    // Compile-time check: every engine client implements the polymorphic RemoteDb trait.
    fn assert_remote_db<T: RemoteDb>() {}
    assert_remote_db::<SqliteRemote>();
    assert_remote_db::<PostgresRemote>();
    #[cfg(feature = "mysql")]
    assert_remote_db::<MysqlRemote>();

    // RemoteValue round-trip across JSON, Node Buffer encoding, Parameter, and SqliteValue.
    assert_eq!(RemoteValue::Null.to_json(), json!(null));
    assert_eq!(RemoteValue::from(true).to_json(), json!(true));
    assert_eq!(RemoteValue::from(42i64).to_json(), json!(42));
    assert_eq!(RemoteValue::from(2.5f64).to_json(), json!(2.5));
    assert_eq!(RemoteValue::from("hello").to_json(), json!("hello"));
    let buf_val = RemoteValue::from(vec![0xDEu8, 0xAD, 0xBE, 0xEF]);
    let buf_json = serde_json::to_value(&buf_val).unwrap();
    assert_eq!(
        buf_json,
        json!({"type": "Buffer", "data": [222, 173, 190, 239]})
    );
    assert_eq!(RemoteValue::from_json(buf_json), buf_val);
    let obj_val = RemoteValue::Json(json!({"type": "Buffer", "data": "not-an-array"}));
    assert_eq!(RemoteValue::from_json(obj_val.to_json()), obj_val);
    assert_eq!(
        RemoteValue::Bool(true).to_sqlite_value(),
        SqliteValue::Integer(1)
    );
    assert_eq!(
        RemoteValue::Bytes(vec![1, 2]).to_sqlite_value(),
        SqliteValue::Blob(vec![1, 2])
    );

    // RemoteQueryResult <-> QueryResult lossless conversion & JSON shape.
    let mut legacy_row = Map::new();
    legacy_row.insert("id".into(), json!(7));
    legacy_row.insert("raw".into(), json!({"type": "Buffer", "data": [9, 8]}));
    let legacy = QueryResult {
        columns: vec![
            QueryColumn {
                name: "id".into(),
                data_type: Some("INTEGER".into()),
            },
            QueryColumn {
                name: "raw".into(),
                data_type: Some("BLOB".into()),
            },
        ],
        rows: vec![legacy_row],
        row_count: 1,
        execution_time_ms: 3,
        truncated: false,
    };
    let unified = RemoteQueryResult::from(legacy.clone());
    assert_eq!(unified.rows[0]["id"], RemoteValue::Integer(7));
    assert_eq!(unified.rows[0]["raw"], RemoteValue::Bytes(vec![9, 8]));
    let serialized = serde_json::to_value(&unified).unwrap();
    assert!(serialized.get("truncated").is_none());
    assert_eq!(serialized["rowCount"], 1);
    assert_eq!(QueryResult::from(unified), legacy);

    // Empty URL and zero pool_size fail with InvalidConfig before touching any driver.
    assert_eq!(
        connect_remote(RemoteDbConfig::new(RemoteDbType::Sqlite, "   "))
            .await
            .err(),
        Some(RemoteDbError::InvalidConfig)
    );
    assert_eq!(
        connect_remote(RemoteDbConfig::new(RemoteDbType::Sqlite, ":memory:").with_pool_size(0))
            .await
            .err(),
        Some(RemoteDbError::InvalidConfig)
    );

    // Polymorphic SQLite `:memory:` round-trip through connect_remote -> Box<dyn RemoteDb>.
    let db: Box<dyn RemoteDb> =
        connect_remote(RemoteDbConfig::new(RemoteDbType::Sqlite, ":memory:"))
            .await
            .unwrap();
    assert_eq!(db.engine_type(), RemoteDbType::Sqlite);
    assert!(!db.readonly());
    db.run_query(
        "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, payload BLOB, meta TEXT)",
        &[],
        RunQueryOptions::default(),
    )
    .await
    .unwrap();
    db.run_query(
        "CREATE VIEW item_names AS SELECT id, name FROM items",
        &[],
        RunQueryOptions::default(),
    )
    .await
    .unwrap();
    let inserted = db
        .run_query(
            "INSERT INTO items (id, name, payload, meta) VALUES (?1, ?2, ?3, ?4)",
            &[
                RemoteValue::Integer(1),
                RemoteValue::Text("alpha".into()),
                RemoteValue::Bytes(vec![1, 2, 3]),
                RemoteValue::Json(json!({"ok": true})),
            ],
            RunQueryOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(inserted.row_count, 1);
    db.run_query(
        "INSERT INTO items (id, name, payload, meta) VALUES (?1, ?2, ?3, ?4)",
        &[
            RemoteValue::Integer(2),
            RemoteValue::Text("beta".into()),
            RemoteValue::Null,
            RemoteValue::Null,
        ],
        RunQueryOptions::default(),
    )
    .await
    .unwrap();

    assert_eq!(db.list_schemas().await.unwrap()[0].name, "main");
    let tables = db.list_tables(None).await.unwrap();
    assert_eq!(tables.len(), 2);
    assert_eq!(tables[0].kind, TableType::View);
    assert_eq!(tables[1].kind, TableType::Table);
    let schema = db.describe_table("main", "items").await.unwrap();
    assert_eq!(schema.columns.len(), 4);
    assert!(schema.columns[0].primary_key);

    let limited = db
        .run_query(
            "SELECT id, name, payload FROM items ORDER BY id",
            &[],
            RunQueryOptions {
                max_rows: 1,
                ..RunQueryOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(limited.row_count, 1);
    assert!(limited.truncated);
    assert_eq!(limited.rows[0]["id"], RemoteValue::Integer(1));
    assert_eq!(limited.rows[0]["name"], RemoteValue::Text("alpha".into()));
    assert_eq!(
        limited.rows[0]["payload"],
        RemoteValue::Bytes(vec![1, 2, 3])
    );
    db.disconnect().await;
    assert_eq!(db.list_schemas().await, Err(RemoteDbError::NotConnected));

    // Scoped SQLite file: refused without roots, opened rw then ro with roots.
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("scoped.sqlite");
    let file_str = file.to_str().unwrap().to_owned();
    assert_eq!(
        connect_remote(RemoteDbConfig::new(RemoteDbType::Sqlite, &file_str))
            .await
            .err(),
        Some(RemoteDbError::InvalidConfig)
    );
    let roots = SqliteRoots::new([dir.path()]).unwrap();
    let rw = connect_remote(
        RemoteDbConfig::new(RemoteDbType::Sqlite, &file_str).with_sqlite_roots(roots.clone()),
    )
    .await
    .unwrap();
    rw.run_query(
        "CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)",
        &[],
        RunQueryOptions::default(),
    )
    .await
    .unwrap();
    rw.run_query(
        "INSERT INTO kv VALUES (?1, ?2)",
        &[RemoteValue::from("k1"), RemoteValue::from("v1")],
        RunQueryOptions::default(),
    )
    .await
    .unwrap();
    rw.disconnect().await;

    let ro = connect_remote(
        RemoteDbConfig::new(RemoteDbType::Sqlite, &file_str)
            .with_sqlite_roots(roots)
            .with_readonly(true),
    )
    .await
    .unwrap();
    assert!(ro.readonly());
    assert_eq!(
        ro.run_query("DELETE FROM kv", &[], RunQueryOptions::default())
            .await
            .unwrap_err(),
        RemoteDbError::ReadonlyViolation
    );
    let read_back = ro
        .run_query(
            "SELECT v FROM kv WHERE k = ?1",
            &[RemoteValue::from("k1")],
            RunQueryOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(read_back.rows[0]["v"], RemoteValue::Text("v1".into()));
    ro.disconnect().await;

    // Postgres & MySQL dispatch enforce SSRF before invoking any driver hook and map DatabaseConfig cleanly.
    let public_v4 = IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34));
    let private_v4 = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5));
    let pg_calls = Arc::new(AtomicUsize::new(0));
    let pg_calls_hook = Arc::clone(&pg_calls);
    let pg_hooks = ConnectRemoteHooks {
        postgres: Some(Arc::new(move |target, cfg| {
            pg_calls_hook.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                let db_cfg = target.to_postgres_database_config(cfg.pool_size);
                assert_eq!(db_cfg.host.as_deref(), Some("db.example.test"));
                assert_eq!(db_cfg.port, Some(5433));
                assert_eq!(db_cfg.database.as_deref(), Some("analytics"));
                assert_eq!(db_cfg.max, Some(6));
                assert_eq!(db_cfg.connection_timeout_millis, Some(5_000));
                assert_eq!(db_cfg.ssl, Some(DatabaseSsl::Enabled(true)));
                let mem = SqliteRemote::connect(":memory:", cfg.readonly, &SqliteRoots::default())
                    .await?;
                Ok(Box::new(mem) as Box<dyn RemoteDb>)
            })
        })),
        resolved_addresses: Some(vec![private_v4]),
        ..ConnectRemoteHooks::default()
    };
    assert_eq!(
        connect_remote_with_hooks(
            RemoteDbConfig::new(
                RemoteDbType::Postgresql,
                "postgresql://reader:pw@db.example.test:5433/analytics?sslmode=verify-full&connect_timeout=5",
            )
            .with_pool_size(6)
            .with_readonly(true),
            pg_hooks.clone(),
        )
        .await
        .err(),
        Some(RemoteDbError::RefusedTarget)
    );
    assert_eq!(pg_calls.load(Ordering::SeqCst), 0);

    let pg_ok = connect_remote_with_hooks(
        RemoteDbConfig::new(
            RemoteDbType::Postgresql,
            "postgresql://reader:pw@db.example.test:5433/analytics?sslmode=verify-full&connect_timeout=5",
        )
        .with_pool_size(6)
        .with_readonly(true),
        ConnectRemoteHooks {
            resolved_addresses: Some(vec![public_v4]),
            ..pg_hooks
        },
    )
    .await
    .unwrap();
    assert_eq!(pg_calls.load(Ordering::SeqCst), 1);
    assert!(pg_ok.readonly());
    pg_ok.disconnect().await;

    // Pinned IP is dialed when sslmode=disable, and sanitized MySQL URL preserves SNI or pins IP safely.
    let pg_disabled = server_target_with_addresses(
        "postgres://u@db.example.test/app?sslmode=disable",
        ServerEngine::Postgresql,
        vec![public_v4],
        TargetOptions::default(),
    )
    .unwrap()
    .to_postgres_database_config(2);
    assert_eq!(pg_disabled.host.as_deref(), Some("93.184.216.34"));
    assert_eq!(pg_disabled.ssl, Some(DatabaseSsl::Enabled(false)));

    let mysql_verified = server_target_with_addresses(
        "mysql://bob:p%40ss@db.example.test:3307/shop?ssl-mode=VERIFY_IDENTITY",
        ServerEngine::Mysql,
        vec![public_v4],
        TargetOptions::default(),
    )
    .unwrap();
    assert_eq!(
        mysql_verified.sanitized_mysql_url(),
        "mysql://bob:p%40ss@db.example.test:3307/shop?ssl-mode=VERIFY_IDENTITY"
    );
    let mysql_plain = server_target_with_addresses(
        "mysql://bob@db.example.test/shop?ssl-mode=DISABLED",
        ServerEngine::Mysql,
        vec![public_v4],
        TargetOptions::default(),
    )
    .unwrap();
    assert_eq!(
        mysql_plain.sanitized_mysql_url(),
        "mysql://bob@93.184.216.34:3306/shop?ssl-mode=DISABLED"
    );

    // MySQL SSRF refusal happens before feature/driver check in both default and `--features mysql` builds.
    assert_eq!(
        connect_remote_with_addresses(
            RemoteDbConfig::new(RemoteDbType::Mysql, "mysql://bob@db.example.test/shop"),
            vec![private_v4],
        )
        .await
        .err(),
        Some(RemoteDbError::RefusedTarget)
    );

    // Without the `mysql` feature, valid MySQL targets return `DriverNotInstalled` (matching TS `driver-not-installed`).
    #[cfg(not(feature = "mysql"))]
    assert_eq!(
        connect_remote_with_addresses(
            RemoteDbConfig::new(RemoteDbType::Mysql, "mysql://bob@db.example.test/shop"),
            vec![public_v4],
        )
        .await
        .err(),
        Some(RemoteDbError::DriverNotInstalled)
    );

    // MySQL hook dispatch works under both default and `--features mysql` builds.
    let mysql_calls = Arc::new(AtomicUsize::new(0));
    let mysql_calls_hook = Arc::clone(&mysql_calls);
    let mysql_handle = connect_remote_with_hooks(
        RemoteDbConfig::new(RemoteDbType::Mysql, "mysql://bob@db.example.test/shop")
            .with_readonly(true),
        ConnectRemoteHooks {
            mysql: Some(Arc::new(move |target, cfg| {
                mysql_calls_hook.fetch_add(1, Ordering::SeqCst);
                Box::pin(async move {
                    assert_eq!(target.database, "shop");
                    assert_eq!(cfg.engine_type, RemoteDbType::Mysql);
                    let mem =
                        SqliteRemote::connect(":memory:", cfg.readonly, &SqliteRoots::default())
                            .await?;
                    Ok(Box::new(mem) as Box<dyn RemoteDb>)
                })
            })),
            resolved_addresses: Some(vec![public_v4]),
            ..ConnectRemoteHooks::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(mysql_calls.load(Ordering::SeqCst), 1);
    mysql_handle.disconnect().await;
}
