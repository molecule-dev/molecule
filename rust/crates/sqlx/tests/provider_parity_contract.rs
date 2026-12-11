use std::sync::{Arc, Mutex};

use molecule_api::{
    bond::Registry,
    config::{ConfigProvider, Values},
    data_store::{
        DataStoreProvider, FindManyOptions, MAX_DEFAULT_LIMIT, SqlDataStore, WhereCondition,
        WhereOperator,
    },
    database::{
        Cell, Database, DatabaseConfig, DatabaseError, DatabaseProvider, DatabaseSsl, ErrorKind,
        Parameter, SqlDialect, get_pool, has_active_transaction, has_pool, set_pool,
        with_ambient_transaction,
    },
    secrets::SecretValue,
};
use molecule_api_sqlx::{
    ConfiguredPostgresPool, Failure, FailureReporter, Operation, Postgres, Sqlite,
    derive_ssl_with_env,
};
use serde_json::{Map, Value, json};
use uuid::Uuid;

struct EmptyConfig;

impl ConfigProvider for EmptyConfig {
    fn get(&self, _: &str) -> Option<SecretValue> {
        None
    }

    fn get_all(&self) -> Values {
        Values::new()
    }
}

fn capture_failures() -> (Arc<Mutex<Vec<Failure>>>, FailureReporter) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    let reporter = FailureReporter::new(move |failure| sink.lock().unwrap().push(failure));
    (events, reporter)
}

#[tokio::test]
async fn postgres_database_provider_and_config_factory_contract() {
    let (events, reporter) = capture_failures();
    let base_config = DatabaseConfig {
        connection_string: Some("postgres://rust@127.0.0.1:1/rust-provider-base".to_owned()),
        max: Some(4),
        min: Some(0),
        connection_timeout_millis: Some(1_000),
        idle_timeout_millis: Some(5_000),
        ..DatabaseConfig::default()
    };
    let pg = Postgres::connect_lazy(base_config, reporter.clone()).unwrap();
    let provider: &dyn DatabaseProvider = &pg;

    let default_pool = provider.pool();
    assert_eq!(default_pool.sql_dialect(), SqlDialect::Postgres);
    assert!(default_pool.supports_interactive_transactions());
    assert!(default_pool.stats().is_some());

    // Manual transaction statements on pool.query() are rejected before acquiring a connection.
    for raw_tx in [
        "BEGIN",
        "/* leading comment */ START TRANSACTION",
        "-- comment\nBEGIN WORK",
    ] {
        let err = default_pool.query(raw_tx, &[]).await.unwrap_err();
        assert_eq!(err.kind(), ErrorKind::Query);
    }

    // create_pool accepts URL, discrete fields, Unix socket, and every DatabaseSsl variant.
    let pem_cert = [
        "-----BEGIN ",
        "CERTIFICATE-----\nTEST\n-----END ",
        "CERTIFICATE-----\n",
    ]
    .concat();
    let pem_key = [
        "-----BEGIN ",
        "PRIVATE KEY-----\nTEST\n-----END ",
        "PRIVATE KEY-----\n",
    ]
    .concat();
    for valid in [
        DatabaseConfig {
            connection_string: Some("postgres://rust@127.0.0.1:1/rust-created".to_owned()),
            max: Some(8),
            min: Some(0),
            connection_timeout_millis: Some(2_000),
            idle_timeout_millis: Some(0),
            ..DatabaseConfig::default()
        },
        DatabaseConfig {
            host: Some("db.example.test".to_owned()),
            port: Some(5433),
            database: Some("rust-discrete".to_owned()),
            user: Some("rust-user".to_owned()),
            password: Some("rust-pw".to_owned()),
            ssl: Some(DatabaseSsl::Enabled(true)),
            ..DatabaseConfig::default()
        },
        DatabaseConfig {
            host: Some("db.example.test".to_owned()),
            ssl: Some(DatabaseSsl::Config {
                reject_unauthorized: Some(false),
                ca: Some(pem_cert.clone()),
                cert: Some(pem_cert),
                key: Some(pem_key),
            }),
            ..DatabaseConfig::default()
        },
        DatabaseConfig {
            host: Some("/var/run/postgresql".to_owned()),
            database: Some("rust-socket".to_owned()),
            ssl: Some(DatabaseSsl::Enabled(false)),
            ..DatabaseConfig::default()
        },
    ] {
        let created = provider.create_pool(valid).unwrap();
        assert_eq!(created.sql_dialect(), SqlDialect::Postgres);
        assert!(created.supports_interactive_transactions());
        created.close().await;
    }

    // Validation errors fail fast with clear ErrorKind and telemetry.
    let zero_max = provider
        .create_pool(DatabaseConfig {
            max: Some(0),
            ..DatabaseConfig::default()
        })
        .err()
        .unwrap();
    assert_eq!(zero_max.kind(), ErrorKind::InvalidParameters);

    let min_gt_max = provider
        .create_pool(DatabaseConfig {
            max: Some(2),
            min: Some(5),
            ..DatabaseConfig::default()
        })
        .err()
        .unwrap();
    assert_eq!(min_gt_max.kind(), ErrorKind::InvalidParameters);

    let bad_url = provider
        .create_pool(DatabaseConfig {
            connection_string: Some("not-a-valid-postgres-url".to_owned()),
            ..DatabaseConfig::default()
        })
        .err()
        .unwrap();
    assert_eq!(bad_url.kind(), ErrorKind::Connection);
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event.operation == Operation::Open && event.kind == ErrorKind::Connection)
    );

    // ConfiguredPostgresPool implements both Database (lazy) and DatabaseProvider.
    let configured = Arc::new(ConfiguredPostgresPool::new(
        Arc::new(EmptyConfig),
        reporter.clone(),
    ));
    assert_eq!(configured.sql_dialect(), SqlDialect::Postgres);
    assert!(configured.stats().is_none());
    let configured_provider: &dyn DatabaseProvider = configured.as_ref();
    let lazy_pool = configured_provider.pool();
    assert_eq!(lazy_pool.sql_dialect(), SqlDialect::Postgres);
    assert!(!configured.is_open().await);

    let registry = Registry::default();
    set_pool(&registry, configured.clone()).unwrap();
    assert!(has_pool(&registry));
    let bonded = get_pool(&registry).unwrap();
    let err = bonded.query("SELECT 1", &[]).await.unwrap_err();
    assert_eq!(err.kind(), ErrorKind::Connection);
    assert!(
        std::error::Error::source(&err)
            .unwrap()
            .to_string()
            .contains("DATABASE_URL")
    );
    assert!(!configured.is_open().await);

    let custom = configured_provider
        .create_pool(DatabaseConfig {
            connection_string: Some("postgres://rust@127.0.0.1:1/rust-from-configured".to_owned()),
            ..DatabaseConfig::default()
        })
        .unwrap();
    assert_eq!(custom.sql_dialect(), SqlDialect::Postgres);
    custom.close().await;
    default_pool.close().await;
    pg.close().await;
}

#[test]
fn postgres_database_provider_sync_create_pool_outside_runtime_contract() {
    // Calling Postgres::from_config / DatabaseProvider::create_pool outside any Tokio runtime
    // must validate eagerly and return a lazy Database handle without panicking.
    let reporter = FailureReporter::default();
    assert_eq!(
        Postgres::connect_lazy(
            DatabaseConfig {
                connection_string: Some("postgres://rust@127.0.0.1:1/rust-sync".to_owned()),
                ..DatabaseConfig::default()
            },
            reporter.clone(),
        )
        .err()
        .unwrap()
        .kind(),
        ErrorKind::Connection
    );

    let configured = ConfiguredPostgresPool::new(Arc::new(EmptyConfig), reporter);
    let provider: &dyn DatabaseProvider = &configured;
    let pool = provider
        .create_pool(DatabaseConfig {
            connection_string: Some("postgres://rust@127.0.0.1:1/rust-sync".to_owned()),
            max: Some(4),
            ..DatabaseConfig::default()
        })
        .unwrap();
    assert_eq!(pool.sql_dialect(), SqlDialect::Postgres);
    assert!(pool.stats().is_some());

    assert_eq!(
        provider
            .create_pool(DatabaseConfig {
                max: Some(0),
                ..DatabaseConfig::default()
            })
            .err()
            .unwrap()
            .kind(),
        ErrorKind::InvalidParameters
    );
    assert_eq!(
        provider
            .create_pool(DatabaseConfig {
                connection_string: Some("://bad-url".to_owned()),
                ..DatabaseConfig::default()
            })
            .err()
            .unwrap()
            .kind(),
        ErrorKind::Connection
    );
}

#[test]
fn postgres_derive_ssl_verify_by_default_and_env_overrides_contract() {
    // Local / explicit disable URLs -> no TLS.
    for local in [
        "postgres://localhost:5432/myapp",
        "postgres://127.0.0.1:5432/myapp",
        "postgres://[::1]:5432/myapp",
        "postgres://user:pw@172.17.0.1:5432/myapp?sslmode=disable",
        "postgres:///myapp",
        "postgresql:///myapp",
        "postgres://user:pw@db.example.test/myapp?host=/var/run/postgresql",
    ] {
        assert_eq!(
            derive_ssl_with_env(local, None, None),
            DatabaseSsl::Enabled(false),
            "expected no TLS for local URL {local}"
        );
    }

    let remote = "postgres://user:pw@db.example-cloud.test:5432/app";
    // Remote default: verify server cert against system CA store.
    assert_eq!(
        derive_ssl_with_env(remote, None, None),
        DatabaseSsl::Enabled(true)
    );

    // Explicit opt-out via env var or URL sslmode=no-verify.
    assert_eq!(
        derive_ssl_with_env(remote, None, Some("false")),
        DatabaseSsl::Config {
            reject_unauthorized: Some(false),
            ca: None,
            key: None,
            cert: None,
        }
    );
    assert_eq!(
        derive_ssl_with_env(
            "postgres://user:pw@db.example-cloud.test:5432/app?sslmode=no-verify",
            None,
            None,
        ),
        DatabaseSsl::Config {
            reject_unauthorized: Some(false),
            ca: None,
            key: None,
            cert: None,
        }
    );

    // Private CA file via PGSSLROOTCERT keeps verification enabled.
    let dir = std::env::temp_dir().join(format!("rust-pg-ssl-{}", Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let ca_path = dir.join("ca.pem");
    let pem = [
        "-----BEGIN ",
        "CERTIFICATE-----\nTEST\n-----END ",
        "CERTIFICATE-----\n",
    ]
    .concat();
    std::fs::write(&ca_path, &pem).unwrap();
    assert_eq!(
        derive_ssl_with_env(remote, ca_path.to_str(), Some("false")),
        DatabaseSsl::Config {
            reject_unauthorized: Some(true),
            ca: Some(pem),
            key: None,
            cert: None,
        }
    );

    // Unreadable PGSSLROOTCERT falls back to system CA verification (does not disable verification).
    let missing = dir.join("missing.pem");
    assert_eq!(
        derive_ssl_with_env(remote, missing.to_str(), None),
        DatabaseSsl::Enabled(true)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn sqlx_ambient_transaction_routes_direct_pool_queries_and_isolates_unrelated_pools() {
    let primary = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let secondary = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );

    primary
        .query(
            "CREATE TABLE items (id TEXT PRIMARY KEY, label TEXT, weight INTEGER)",
            &[],
        )
        .await
        .unwrap();
    secondary
        .query(
            "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)",
            &[],
        )
        .await
        .unwrap();

    let store = SqlDataStore::new(primary.clone());

    // 1. Direct pool.query(), concurrent tokio::join! queries, nested ambient tx, and SqlDataStore
    //    writes all execute inside the same ambient transaction and roll back atomically on Err.
    assert!(!has_active_transaction());
    let rollback_result: Result<(), DatabaseError> =
        with_ambient_transaction(primary.as_ref(), || {
            let primary = primary.clone();
            let secondary = secondary.clone();
            let store = &store;
            async move {
                assert!(has_active_transaction());
                // Concurrent direct queries on the max_connections(1) pool must serialize onto the
                // active ambient transaction without deadlocking.
                let (first, second) = tokio::join!(
                    primary.query(
                        "INSERT INTO items (id, label, weight) VALUES ($1, $2, $3)",
                        &[
                            Parameter::Text("rb-1"),
                            Parameter::Text("direct-a"),
                            Parameter::Integer(10),
                        ],
                    ),
                    primary.query(
                        "INSERT INTO items (id, label, weight) VALUES ($1, $2, $3)",
                        &[
                            Parameter::Text("rb-2"),
                            Parameter::Text("direct-b"),
                            Parameter::Integer(20),
                        ],
                    ),
                );
                first?;
                second?;

                // Nested with_ambient_transaction joins the outer transaction without opening a second one.
                with_ambient_transaction(primary.as_ref(), || async {
                    let mut record = Map::new();
                    record.insert("id".to_owned(), json!("rb-3"));
                    record.insert("label".to_owned(), json!("nested-store"));
                    record.insert("weight".to_owned(), Value::Null);
                    store.create("items", &record).await?;
                    Ok::<_, DatabaseError>(())
                })
                .await?;

                // Unrelated pool without an active transaction must NOT be hijacked by primary's tx.
                secondary
                    .query(
                        "INSERT INTO notes (id, body) VALUES ($1, $2)",
                        &[Parameter::Integer(1), Parameter::Text("isolated-note")],
                    )
                    .await?;

                // All 3 rows are visible inside the transaction before rollback.
                assert_eq!(store.count("items", None).await?, 3);
                Err(DatabaseError::new(ErrorKind::Query, None, None))
            }
        })
        .await;
    assert!(rollback_result.is_err());
    assert!(!has_active_transaction());

    // Primary rolled back completely; secondary kept its independent write.
    assert_eq!(store.count("items", None).await.unwrap(), 0);
    let secondary_rows = secondary
        .query("SELECT body FROM notes WHERE id = 1", &[])
        .await
        .unwrap()
        .rows;
    assert_eq!(secondary_rows.len(), 1);
    assert_eq!(
        secondary_rows[0]["body"],
        Cell::Text("isolated-note".to_owned())
    );

    // 2. Successful ambient transaction commits direct pool.query() + SqlDataStore mutations.
    with_ambient_transaction(primary.as_ref(), || {
        let primary = primary.clone();
        let store = &store;
        async move {
            primary
                .query(
                    "INSERT INTO items (id, label, weight) VALUES ($1, $2, $3)",
                    &[
                        Parameter::Text("ok-1"),
                        Parameter::Text("committed-direct"),
                        Parameter::Integer(1),
                    ],
                )
                .await?;
            let mut record = Map::new();
            record.insert("id".to_owned(), json!("ok-2"));
            record.insert("label".to_owned(), json!("committed-store"));
            record.insert("weight".to_owned(), Value::Null);
            store.create("items", &record).await?;
            Ok::<_, DatabaseError>(())
        }
    })
    .await
    .unwrap();

    assert_eq!(store.count("items", None).await.unwrap(), 2);
    // FindManyOptions limit = Some(0) returns 0 rows; omitted limit uses default cap (<= MAX_DEFAULT_LIMIT).
    let zero_rows = store
        .find_many(
            "items",
            FindManyOptions {
                limit: Some(0),
                ..FindManyOptions::default()
            },
        )
        .await
        .unwrap();
    assert!(zero_rows.is_empty());

    let capped_rows = store
        .find_many(
            "items",
            FindManyOptions {
                limit: Some(MAX_DEFAULT_LIMIT + 500),
                ..FindManyOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(capped_rows.len(), 2);

    // Null weight round-trips as Value::Null and matches IsNull condition.
    let null_rows = store
        .find_many(
            "items",
            FindManyOptions {
                conditions: Some(vec![WhereCondition {
                    field: "weight".to_owned(),
                    operator: WhereOperator::IsNull,
                    value: None,
                }]),
                ..FindManyOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(null_rows.len(), 1);
    assert_eq!(null_rows[0]["id"], json!("ok-2"));
    assert_eq!(null_rows[0]["weight"], Value::Null);

    primary.close().await;
    secondary.close().await;
}

#[cfg(feature = "mysql")]
#[tokio::test]
async fn mysql_database_provider_and_config_factory_contract() {
    use molecule_api_sqlx::{ConfiguredMysqlPool, Mysql};

    let (events, reporter) = capture_failures();
    let mysql = Mysql::connect_lazy(
        DatabaseConfig {
            connection_string: Some("mysql://rust@127.0.0.1:1/rust-mysql-base".to_owned()),
            max: Some(6),
            min: Some(0),
            connection_timeout_millis: Some(1_000),
            idle_timeout_millis: Some(5_000),
            ..DatabaseConfig::default()
        },
        reporter.clone(),
    )
    .unwrap();
    let provider: &dyn DatabaseProvider = &mysql;

    let default_pool = provider.pool();
    assert_eq!(default_pool.sql_dialect(), SqlDialect::Mysql);
    assert!(default_pool.supports_interactive_transactions());
    assert!(default_pool.stats().is_some());

    let pem_cert = [
        "-----BEGIN ",
        "CERTIFICATE-----\nTEST\n-----END ",
        "CERTIFICATE-----\n",
    ]
    .concat();
    let pem_key = [
        "-----BEGIN ",
        "PRIVATE KEY-----\nTEST\n-----END ",
        "PRIVATE KEY-----\n",
    ]
    .concat();
    for valid in [
        DatabaseConfig {
            connection_string: Some("mysql://rust@127.0.0.1:1/rust-mysql-created".to_owned()),
            max: Some(12),
            ..DatabaseConfig::default()
        },
        DatabaseConfig {
            host: Some("127.0.0.1".to_owned()),
            port: Some(3307),
            database: Some("rust-discrete".to_owned()),
            user: Some("rust-user".to_owned()),
            password: Some("rust-pw".to_owned()),
            max: Some(20),
            connection_timeout_millis: Some(5_000),
            ssl: Some(DatabaseSsl::Enabled(true)),
            ..DatabaseConfig::default()
        },
        // Explicit partial config (host + user without MYSQL_URL/MYSQL_DATABASE) is accepted.
        DatabaseConfig {
            host: Some("discrete-host".to_owned()),
            user: Some("discrete-user".to_owned()),
            ssl: Some(DatabaseSsl::Config {
                reject_unauthorized: Some(false),
                ca: Some(pem_cert.clone()),
                cert: Some(pem_cert),
                key: Some(pem_key),
            }),
            ..DatabaseConfig::default()
        },
        DatabaseConfig {
            host: Some("127.0.0.1".to_owned()),
            ssl: Some(DatabaseSsl::Enabled(false)),
            ..DatabaseConfig::default()
        },
    ] {
        let created = provider.create_pool(valid).unwrap();
        assert_eq!(created.sql_dialect(), SqlDialect::Mysql);
        assert!(created.supports_interactive_transactions());
        created.close().await;
    }

    // Pool limit validation and malformed URL fail fast.
    assert_eq!(
        provider
            .create_pool(DatabaseConfig {
                host: Some("127.0.0.1".to_owned()),
                max: Some(0),
                ..DatabaseConfig::default()
            })
            .err()
            .unwrap()
            .kind(),
        ErrorKind::InvalidParameters
    );
    assert_eq!(
        provider
            .create_pool(DatabaseConfig {
                host: Some("127.0.0.1".to_owned()),
                max: Some(2),
                min: Some(5),
                ..DatabaseConfig::default()
            })
            .err()
            .unwrap()
            .kind(),
        ErrorKind::InvalidParameters
    );
    assert_eq!(
        provider
            .create_pool(DatabaseConfig {
                connection_string: Some("not-a-valid-mysql-url".to_owned()),
                ..DatabaseConfig::default()
            })
            .err()
            .unwrap()
            .kind(),
        ErrorKind::Connection
    );
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event.operation == Operation::Open && event.kind == ErrorKind::Connection)
    );

    // ConfiguredMysqlPool implements both Database (lazy) and DatabaseProvider.
    let configured = Arc::new(ConfiguredMysqlPool::new(
        Arc::new(EmptyConfig),
        reporter.clone(),
    ));
    assert_eq!(configured.sql_dialect(), SqlDialect::Mysql);
    assert!(configured.stats().is_none());
    let configured_provider: &dyn DatabaseProvider = configured.as_ref();
    let lazy_pool = configured_provider.pool();
    assert_eq!(lazy_pool.sql_dialect(), SqlDialect::Mysql);
    assert!(!configured.is_open().await);

    let registry = Registry::default();
    set_pool(&registry, configured.clone()).unwrap();
    assert!(has_pool(&registry));
    let bonded = get_pool(&registry).unwrap();
    let err = bonded.query("SELECT 1", &[]).await.unwrap_err();
    assert_eq!(err.kind(), ErrorKind::Connection);
    assert!(
        std::error::Error::source(&err)
            .unwrap()
            .to_string()
            .contains("MYSQL_URL")
    );
    assert!(!configured.is_open().await);

    let custom = configured_provider
        .create_pool(DatabaseConfig {
            connection_string: Some("mysql://rust@127.0.0.1:1/rust-from-configured".to_owned()),
            ..DatabaseConfig::default()
        })
        .unwrap();
    assert_eq!(custom.sql_dialect(), SqlDialect::Mysql);
    custom.close().await;
    default_pool.close().await;
    mysql.close().await;
}

#[cfg(feature = "mysql")]
#[test]
fn mysql_database_provider_sync_create_pool_outside_runtime_contract() {
    use molecule_api_sqlx::{ConfiguredMysqlPool, Mysql};

    let reporter = FailureReporter::default();
    assert_eq!(
        Mysql::connect_lazy(
            DatabaseConfig {
                connection_string: Some("mysql://rust@127.0.0.1:1/rust-sync".to_owned()),
                ..DatabaseConfig::default()
            },
            reporter.clone(),
        )
        .err()
        .unwrap()
        .kind(),
        ErrorKind::Connection
    );

    let configured = ConfiguredMysqlPool::new(Arc::new(EmptyConfig), reporter);
    let provider: &dyn DatabaseProvider = &configured;
    let pool = provider
        .create_pool(DatabaseConfig {
            connection_string: Some("mysql://rust@127.0.0.1:1/rust-sync".to_owned()),
            max: Some(4),
            ..DatabaseConfig::default()
        })
        .unwrap();
    assert_eq!(pool.sql_dialect(), SqlDialect::Mysql);
    assert!(pool.stats().is_some());

    assert_eq!(
        provider
            .create_pool(DatabaseConfig {
                host: Some("127.0.0.1".to_owned()),
                max: Some(0),
                ..DatabaseConfig::default()
            })
            .err()
            .unwrap()
            .kind(),
        ErrorKind::InvalidParameters
    );
}

#[cfg(feature = "mysql")]
#[test]
fn mysql_ddl_translation_prefixes_unique_json_and_checked_refusal_contract() {
    use molecule_api_sqlx::{
        MysqlMigrationRestriction, translate_ddl_to_mysql, translate_ddl_to_mysql_checked,
    };

    // 1. Index prefixes on TEXT / VARCHAR(>191), hyphenated tables, inline UNIQUE hoisting,
    //    table-level UNIQUE prefixing, JSON index dropping, functional index dropping, and
    //    preserving already-prefixed index columns.
    let ddl = r#"
        CREATE TABLE IF NOT EXISTS "resource-shares" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            "email" TEXT UNIQUE NOT NULL,
            "rt" VARCHAR(255) NOT NULL,
            "short_code" VARCHAR(191) UNIQUE,
            "long_bio" CHARACTER VARYING(500) NOT NULL REFERENCES "users"("id") ON DELETE CASCADE UNIQUE,
            "data" JSONB NOT NULL DEFAULT '{}'::jsonb,
            "note" TINYTEXT DEFAULT 'draft',
            CONSTRAINT "uq_rt_id" UNIQUE ("rt", "id")
        );
        CREATE INDEX "idx_rt" ON "resource-shares" ("rt" DESC);
        CREATE INDEX "idx_prefixed" ON "resource-shares" ("email"(64));
        CREATE INDEX "idx_short" ON "resource-shares" ("short_code");
        CREATE INDEX "idx_json" ON "resource-shares" USING GIN ("data");
        CREATE UNIQUE INDEX "idx_expr" ON "resource-shares" ("id", COALESCE("rt", ''));
        ALTER TABLE "resource-shares" ADD COLUMN IF NOT EXISTS "extra_text" TEXT UNIQUE DEFAULT 'hello';
        CREATE INDEX "idx_extra" ON "resource-shares" ("extra_text");
    "#;
    let translated = translate_ddl_to_mysql_checked(ddl, Some("010_shares.sql")).unwrap();
    assert_eq!(
        translated.len(),
        6,
        "expected CREATE TABLE + 3 valid CREATE INDEX + ALTER TABLE + 1 post-ALTER index, got: {translated:?}"
    );

    let create = &translated[0];
    assert!(create.contains("CHAR(36)"));
    assert!(create.contains("DEFAULT (UUID())"));
    assert!(
        create.contains(r#"UNIQUE ("email"(191))"#),
        "create={create}"
    );
    assert!(
        create.contains(r#""short_code" VARCHAR(191) UNIQUE"#),
        "VARCHAR(191) must stay inline UNIQUE: {create}"
    );
    assert!(
        create.contains(r#"FOREIGN KEY ("long_bio") REFERENCES "users"("id") ON DELETE CASCADE"#),
        "create={create}"
    );
    assert!(
        create.contains(r#"UNIQUE ("long_bio"(191))"#),
        "create={create}"
    );
    assert!(
        create.contains(r#"CONSTRAINT "uq_rt_id" UNIQUE ("rt"(191), "id")"#),
        "create={create}"
    );
    assert!(create.contains("DEFAULT ('{}')"), "create={create}");
    assert!(create.contains("DEFAULT ('draft')"), "create={create}");

    assert!(
        translated[1].contains(r#"("rt"(191) DESC)"#),
        "idx_rt={}",
        translated[1]
    );
    assert!(
        translated[2].contains(r#"("email"(64))"#),
        "already-prefixed column must be preserved: {}",
        translated[2]
    );
    assert!(
        translated[3].contains(r#"("short_code")"#) && !translated[3].contains("(191)"),
        "VARCHAR(191) must not be prefixed: {}",
        translated[3]
    );
    assert!(
        !translated.iter().any(|s| s.contains("idx_json")),
        "JSON index must be dropped"
    );
    assert!(
        !translated.iter().any(|s| s.contains("idx_expr")),
        "expression index must be dropped"
    );

    let alter = &translated[4];
    assert!(!alter.contains("IF NOT EXISTS"));
    assert!(alter.contains("DEFAULT ('hello')"), "alter={alter}");
    assert!(
        alter.contains(r#", ADD UNIQUE ("extra_text"(191))"#),
        "alter={alter}"
    );
    assert!(
        translated[5].contains(r#"("extra_text"(191))"#),
        "post-ALTER TEXT index must be prefixed: {}",
        translated[5]
    );

    // 2. Checked translator refuses UNIQUE partial indexes and ON DELETE/UPDATE SET DEFAULT
    //    before translating, while ignoring comments & string literals.
    let refused = r#"
        CREATE TABLE "payment_methods" ("id" UUID PRIMARY KEY, "userId" UUID NOT NULL, "isDefault" BOOLEAN NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS "pm_default" ON "payment_methods" ("userId") WHERE "isDefault" = true;
    "#;
    let issues = translate_ddl_to_mysql_checked(refused, Some("payment_methods.sql")).unwrap_err();
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].file, "payment_methods.sql");
    assert_eq!(
        issues[0].restriction,
        MysqlMigrationRestriction::UniquePartialIndex
    );

    let set_default = r#"
        CREATE TABLE "child" ("parent_id" UUID REFERENCES "parent"("id") ON DELETE SET DEFAULT);
    "#;
    let issues = translate_ddl_to_mysql_checked(set_default, Some("child.sql")).unwrap_err();
    assert_eq!(issues.len(), 1);
    assert_eq!(
        issues[0].restriction,
        MysqlMigrationRestriction::SetDefaultReferentialAction
    );

    // Comments and string literals mentioning UNIQUE ... WHERE must NOT trigger refusal.
    let safe_with_comments = r#"
        -- CREATE UNIQUE INDEX "fake" ON "t" ("c") WHERE "c" IS NOT NULL;
        INSERT INTO "notes" ("body") VALUES ('CREATE UNIQUE INDEX "fake" ON "t" ("c") WHERE "c" IS NOT NULL;');
        CREATE INDEX "non_unique_partial" ON "t" ("c") WHERE "c" IS NOT NULL;
        CREATE UNIQUE INDEX "plain_unique" ON "t" ("c");
    "#;
    let checked = translate_ddl_to_mysql_checked(safe_with_comments, Some("safe.sql")).unwrap();
    assert_eq!(checked.len(), 3);
    assert!(!checked[1].contains("WHERE"));
    assert!(checked[2].contains("CREATE UNIQUE INDEX"));
    assert_eq!(checked, translate_ddl_to_mysql(safe_with_comments));
}
