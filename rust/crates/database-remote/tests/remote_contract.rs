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
