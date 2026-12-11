use std::error::Error;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use molecule_api::{
    bond::Registry,
    config::{ConfigProvider, Values},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, with_transaction,
    },
    process_lifecycle::{LifecycleClient, ProcessLifecycle},
    secrets::{Definitions, SecretValue},
};
use molecule_api_process_lifecycle_axum::Lifecycle;
use molecule_api_sqlx::{
    ConfiguredPostgresPool, ConfiguredSqlitePool, Failure, FailureReporter, Operation, Postgres,
    PostgresSettings, PostgresSetupError, PostgresSetupOptions, Sqlite, SqliteSettings,
};
use url::Url;
use uuid::Uuid;

struct Scratch(PathBuf);

struct FixtureConfig(Values);

#[test]
fn postgres_declares_connection_metadata_without_exposing_values_in_debug() {
    let definitions = Definitions::default();
    Postgres::register_secrets(&definitions);
    let definition = definitions.get("DATABASE_URL").unwrap();
    assert!(definition.required);
    assert!(definition.help_url.is_none());
    assert!(definition.pattern.is_none());
    assert!(definition.description.contains("Docker Compose default"));
    assert_eq!(
        definition.example.as_deref(),
        Some("postgres://user:pass@localhost:5432/myapp")
    );
    let default = definition.default.unwrap();
    assert_eq!(
        default.expose(),
        "postgres://molecule:molecule@127.0.0.1:5432/myapp"
    );
    assert!(!format!("{default:?}").contains("postgres://"));
}

impl ConfigProvider for FixtureConfig {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.get(key).cloned()
    }

    fn get_all(&self) -> Values {
        self.0.clone()
    }
}

#[derive(Default)]
struct LateConfig(Mutex<Values>);

impl ConfigProvider for LateConfig {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.lock().unwrap().get(key).cloned()
    }

    fn get_all(&self) -> Values {
        self.0.lock().unwrap().clone()
    }
}

impl Scratch {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("rust-{}", Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // Every test creates and exclusively owns its generated directory.
        let _cleanup = std::fs::remove_dir_all(&self.0);
    }
}

fn failures() -> (Arc<Mutex<Vec<Failure>>>, FailureReporter) {
    let failures = Arc::new(Mutex::new(Vec::new()));
    let events = failures.clone();
    let reporter = FailureReporter::new(move |failure| events.lock().unwrap().push(failure));
    (failures, reporter)
}

async fn transactions(database: &dyn Database, table: &str, returning: bool) {
    let mut insert = format!("INSERT INTO {table} (id, value) VALUES ($1, $2)");
    if returning {
        insert.push_str(" RETURNING value");
    }
    let read = format!("SELECT value FROM {table} ORDER BY id");
    let content = |id| [Parameter::Integer(id), Parameter::Text("rust-transaction")];

    {
        let mut abandoned = database.begin().await.unwrap();
        let result = abandoned.query(&insert, &content(1)).await.unwrap();
        assert_eq!(result.row_count, Some(1));
        if returning {
            assert_eq!(
                result.rows[0]["value"],
                Cell::Text("rust-transaction".into())
            );
        }
    }
    assert!(database.query(&read, &[]).await.unwrap().rows.is_empty());

    let mut outer = database.begin().await.unwrap();
    outer.query(&insert, &content(2)).await.unwrap();
    let mut nested = outer.begin_nested().await.unwrap();
    nested.query(&insert, &content(3)).await.unwrap();
    nested.rollback().await.unwrap();
    outer.query(&insert, &content(3)).await.unwrap();
    let mut nested = outer.begin_nested().await.unwrap();
    nested.query(&insert, &content(4)).await.unwrap();
    nested.commit().await.unwrap();
    outer.commit().await.unwrap();

    let mut connection = database.connect().await.unwrap();
    assert_eq!(connection.query(&read, &[]).await.unwrap().rows.len(), 3);
    drop(connection);
    assert_eq!(database.query(&read, &[]).await.unwrap().rows.len(), 3);

    let result: Result<(), DatabaseError> = with_transaction(database, |transaction| {
        let insert = insert.clone();
        Box::pin(async move {
            transaction.query(&insert, &content(5)).await?;
            Err(DatabaseError::new(ErrorKind::Query, None, None))
        })
    })
    .await;
    assert!(result.is_err());
    assert_eq!(database.query(&read, &[]).await.unwrap().rows.len(), 3);
}

#[tokio::test]
async fn sqlite_configured_default_is_lazy_shared_and_reopened_after_close() {
    let definitions = Definitions::default();
    Sqlite::register_secrets(&definitions);
    let path_definition = definitions.get("SQLITE_PATH").unwrap();
    assert!(!path_definition.required);
    assert_eq!(path_definition.example.as_deref(), Some("./data/app.db"));
    assert_eq!(
        path_definition.default.as_ref().map(SecretValue::expose),
        path_definition.example.as_deref()
    );
    assert!(Definitions::default().get("SQLITE_PATH").is_none());

    let scratch = Scratch::new();
    let path = scratch.0.join("rust-app").join("rust-configured.sqlite3");
    let reporter = FailureReporter::default();
    let configured = Arc::new(ConfiguredSqlitePool::new(
        Arc::new(FixtureConfig(Values::from([(
            "SQLITE_PATH".to_owned(),
            SecretValue::new(path.to_str().unwrap()),
        )]))),
        SqliteSettings::default(),
        reporter,
    ));
    let registry = Registry::default();
    let lifecycle = LifecycleClient::new(&registry);
    let unregister = configured.register_lifecycle(&lifecycle);
    let process = Arc::new(Lifecycle::default());
    lifecycle.set_provider(process.clone()).unwrap();
    assert!(!configured.is_open().await);
    configured.close().await;
    assert!(!path.exists());

    let (first, second) = tokio::join!(configured.pool(), configured.pool());
    let first = first.unwrap();
    assert!(Arc::ptr_eq(&first, &second.unwrap()));
    assert!(configured.is_open().await);
    first
        .query("CREATE TABLE fixture (id INTEGER PRIMARY KEY)", &[])
        .await
        .unwrap();
    first
        .query("INSERT INTO fixture (id) VALUES (1)", &[])
        .await
        .unwrap();
    configured.close().await;
    assert!(!configured.is_open().await);
    assert_eq!(
        first.query("SELECT 1", &[]).await.unwrap_err().kind(),
        ErrorKind::Connection,
    );
    process.mark_ready();
    let ready = process.readiness().await;
    assert!(
        ready
            .checks
            .iter()
            .any(|check| check.name == "database" && check.critical && check.ok)
    );
    assert!(configured.is_open().await);
    let opened = configured.pool().await.unwrap();
    assert!(!Arc::ptr_eq(&first, &opened));
    assert_eq!(
        opened
            .query("SELECT id FROM fixture", &[])
            .await
            .unwrap()
            .rows[0]["id"],
        Cell::Integer(1)
    );
    let shutdown = process.run_shutdown_hooks(None).await;
    assert!(
        shutdown
            .hooks
            .iter()
            .any(|hook| hook.name == "database-pool" && hook.ok)
    );
    assert!(!configured.is_open().await);
    unregister();
}

#[tokio::test]
async fn sqlite_ends_raw_transactions_before_reusing_a_released_connection() {
    let (events, reporter) = failures();
    let database = Sqlite::open("sqlite::memory:", reporter).await.unwrap();
    database
        .query("CREATE TABLE fixture (id INTEGER PRIMARY KEY)", &[])
        .await
        .unwrap();
    for statement in [
        "/* select */ BEGIN IMMEDIATE",
        "-- first marker\n SAVEPOINT rust_checkout",
    ] {
        let error = database.query(statement, &[]).await.unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Query);
        assert!(
            error
                .source()
                .unwrap()
                .to_string()
                .contains("Molecule transaction or connection handle")
        );
    }
    assert_eq!(
        database
            .query("SELECT 'BEGIN; SAVEPOINT' AS phrase", &[])
            .await
            .unwrap()
            .rows[0]["phrase"],
        Cell::Text("BEGIN; SAVEPOINT".into())
    );

    let mut lease = database.connect().await.unwrap();
    lease.query("BEGIN IMMEDIATE", &[]).await.unwrap();
    lease
        .query("INSERT INTO fixture (id) VALUES (1)", &[])
        .await
        .unwrap();
    lease.query("SAVEPOINT nested", &[]).await.unwrap();
    lease
        .query("INSERT INTO fixture (id) VALUES (2)", &[])
        .await
        .unwrap();
    drop(lease);
    let next = database.query("SELECT id FROM fixture", &[]).await.unwrap();
    assert!(next.rows.is_empty());

    let mut lease = database.connect().await.unwrap();
    lease.query("BEGIN", &[]).await.unwrap();
    lease
        .query("INSERT INTO fixture (id) VALUES (3)", &[])
        .await
        .unwrap();
    lease.query("COMMIT", &[]).await.unwrap();
    drop(lease);
    let next = database.query("SELECT id FROM fixture", &[]).await.unwrap();
    assert_eq!(next.rows[0]["id"], Cell::Integer(3));
    database.close().await;
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .all(|event| event.operation == Operation::Query)
    );
}

#[tokio::test]
async fn sqlite_engine_rollback_invalidates_every_open_scope() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    database
        .query("CREATE TABLE fixture (id INTEGER PRIMARY KEY)", &[])
        .await
        .unwrap();
    let mut root = database.begin().await.unwrap();
    root.query("INSERT INTO fixture VALUES (1)", &[])
        .await
        .unwrap();
    let mut child = root.begin_nested().await.unwrap();
    let unique = child
        .query("INSERT OR ROLLBACK INTO fixture VALUES (1)", &[])
        .await
        .unwrap_err();
    assert_eq!(unique.kind(), ErrorKind::UniqueViolation);
    assert!(
        child
            .query("INSERT INTO fixture VALUES (2)", &[])
            .await
            .is_err()
    );
    assert!(child.commit().await.is_err());
    assert!(root.begin_nested().await.is_err());
    assert!(
        root.query("INSERT INTO fixture VALUES (3)", &[])
            .await
            .is_err()
    );
    assert!(root.commit().await.is_err());
    assert!(
        database
            .query("SELECT id FROM fixture", &[])
            .await
            .unwrap()
            .rows
            .is_empty()
    );

    let mut root = database.begin().await.unwrap();
    root.query("INSERT INTO fixture VALUES (4)", &[])
        .await
        .unwrap();
    let mut child = root.begin_nested().await.unwrap();
    child
        .query("INSERT INTO fixture VALUES (5)", &[])
        .await
        .unwrap();
    let mut grandchild = child.begin_nested().await.unwrap();
    grandchild
        .query("INSERT INTO fixture VALUES (6)", &[])
        .await
        .unwrap();
    drop(grandchild);
    drop(child);
    for statement in [
        "\u{feff}/* rust-transaction */ COMMIT",
        "SELECT ';'; -- rust-rollback\n ROLLBACK",
    ] {
        assert!(root.query(statement, &[]).await.is_err());
    }
    root.query("CREATE TRIGGER rust_fixture AFTER INSERT ON fixture BEGIN UPDATE fixture SET id=id WHERE id=NEW.id; END", &[]).await.unwrap();
    root.query("INSERT INTO fixture VALUES (7)", &[])
        .await
        .unwrap();
    root.commit().await.unwrap();
    let verified = database
        .query("SELECT id FROM fixture ORDER BY id", &[])
        .await
        .unwrap();
    assert_eq!(
        verified
            .rows
            .iter()
            .map(|row| row["id"].clone())
            .collect::<Vec<_>>(),
        [Cell::Integer(4), Cell::Integer(7)]
    );
}

#[tokio::test]
async fn sqlite_opens_literal_paths_and_preserves_read_only_urls() {
    let scratch = Scratch::new();
    let path = scratch.0.join("rust-parent").join("rust-file?#%.sqlite3");
    let database = Sqlite::open_path(&path, SqliteSettings::default(), FailureReporter::default())
        .await
        .unwrap();
    assert!(path.is_file());
    database
        .query("CREATE TABLE fixture (id INTEGER PRIMARY KEY)", &[])
        .await
        .unwrap();
    database
        .query("INSERT INTO fixture (id) VALUES (1)", &[])
        .await
        .unwrap();
    database.close().await;

    let url = Url::from_file_path(&path)
        .unwrap()
        .to_string()
        .replacen("file:", "sqlite:", 1);
    let read_only = Sqlite::open(&format!("{url}?mode=ro"), FailureReporter::default())
        .await
        .unwrap();
    assert_eq!(
        read_only
            .query("SELECT id FROM fixture", &[])
            .await
            .unwrap()
            .rows[0]["id"],
        Cell::Integer(1)
    );
    assert_eq!(
        read_only
            .query("DELETE FROM fixture", &[])
            .await
            .unwrap_err()
            .code(),
        Some("8")
    );
    read_only.close().await;

    let override_path = scratch.0.join("rust-overrides.sqlite3");
    let database = Sqlite::open_path(
        &override_path,
        SqliteSettings {
            wal_mode: false,
            foreign_keys: false,
        },
        FailureReporter::default(),
    )
    .await
    .unwrap();
    assert_eq!(
        database
            .query("PRAGMA foreign_keys", &[])
            .await
            .unwrap()
            .rows[0]["foreign_keys"],
        Cell::Integer(0)
    );
    assert_eq!(
        database
            .query("PRAGMA journal_mode", &[])
            .await
            .unwrap()
            .rows[0]["journal_mode"],
        Cell::Text("delete".to_owned())
    );
    database.close().await;
}

#[tokio::test]
async fn sqlite_bindings_pragmas_returning_and_rollback() {
    let scratch = Scratch::new();
    let path = scratch.0.join("rust-conformance.sqlite3");
    let (events, reporter) = failures();
    let database = Sqlite::open(&format!("sqlite://{}", path.display()), reporter)
        .await
        .unwrap();
    for (pragma, column, expected) in [
        ("PRAGMA foreign_keys", "foreign_keys", Cell::Integer(1)),
        (
            "PRAGMA journal_mode",
            "journal_mode",
            Cell::Text("wal".to_owned()),
        ),
        ("PRAGMA busy_timeout", "timeout", Cell::Integer(5000)),
    ] {
        assert_eq!(
            database.query(pragma, &[]).await.unwrap().rows[0][column],
            expected
        );
    }
    let parameters = [
        Parameter::Text("rust-first"),
        Parameter::Text("rust-second"),
    ];
    let result = database
        .query(
            "SELECT $2 AS b, '$9' AS quoted, $1 AS a, $2 AS c, 7 AS \"$11\" /* $122 */ -- $20",
            &parameters,
        )
        .await
        .unwrap();
    assert_eq!(result.rows[0]["a"], Cell::Text("rust-first".into()));
    assert_eq!(result.rows[0]["b"], Cell::Text("rust-second".into()));
    assert_eq!(result.rows[0]["c"], result.rows[0]["b"]);
    assert_eq!(result.rows[0]["quoted"], Cell::Text("$9".into()));
    let result = database
        .query("SELECT ? AS a, ? AS b", &parameters)
        .await
        .unwrap();
    assert_eq!(result.rows[0]["a"], Cell::Text("rust-first".into()));
    for (statement, values) in [
        ("SELECT $1", &parameters[..]),
        ("SELECT $0", &parameters[..1]),
        ("SELECT $2", &parameters[..1]),
        ("SELECT $1, ?", &parameters[..]),
    ] {
        assert_eq!(
            database.query(statement, values).await.unwrap_err().kind(),
            ErrorKind::InvalidParameters
        );
    }

    database
        .query(
            "CREATE TABLE example (id BIGINT PRIMARY KEY, value TEXT NOT NULL)",
            &[],
        )
        .await
        .unwrap();
    transactions(&database, "example", true).await;
    let result = database
        .query(
            "UPDATE example SET value = ? WHERE id = 2 RETURNING value",
            &[Parameter::Text("rust-updated")],
        )
        .await
        .unwrap();
    assert_eq!(result.rows[0]["value"], Cell::Text("rust-updated".into()));
    let result = database
        .query("DELETE FROM example WHERE id = 2 RETURNING value", &[])
        .await
        .unwrap();
    assert_eq!(result.rows[0]["value"], Cell::Text("rust-updated".into()));
    assert_eq!(result.row_count, Some(1));

    let failure = database
        .query(
            "INSERT INTO example (id, value) VALUES (3, 'rust-sensitive-sql')",
            &[],
        )
        .await
        .unwrap_err();
    assert_eq!(failure.kind(), ErrorKind::UniqueViolation);
    assert!(matches!(failure.code(), Some("1555" | "2067")));
    assert!(failure.source().is_some());
    assert!(!format!("{failure:?}").contains("rust-sensitive-sql"));
    database.query("CREATE TABLE child (parent BIGINT REFERENCES example(id) DEFERRABLE INITIALLY DEFERRED)", &[]).await.unwrap();
    let mut transaction = database.begin().await.unwrap();
    transaction
        .query("INSERT INTO child VALUES (1000)", &[])
        .await
        .unwrap();
    let failure = transaction.commit().await.unwrap_err();
    assert_eq!(failure.kind(), ErrorKind::ForeignKeyViolation);
    assert_eq!(failure.code(), Some("787"));
    assert!(
        database
            .query("SELECT parent FROM child", &[])
            .await
            .unwrap()
            .rows
            .is_empty()
    );
    database.close().await;
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event.operation == Operation::Commit
                && event.code.as_deref() == Some("787"))
    );
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_configured_default_recovers_readiness_and_releases_the_shared_pool() {
    let config = Arc::new(LateConfig::default());
    let (events, reporter) = failures();
    let configured = Arc::new(ConfiguredPostgresPool::new(config.clone(), reporter));
    let registry = Registry::default();
    let lifecycle = LifecycleClient::new(&registry);
    let unregister = configured.register_lifecycle(&lifecycle);
    let process = Arc::new(Lifecycle::default());
    lifecycle.set_provider(process.clone()).unwrap();
    configured.close().await;
    assert!(!configured.is_open().await);
    assert!(events.lock().unwrap().is_empty());

    process.mark_ready();
    assert!(process.run_warmup().await.ok);
    let failed_probe = process.readiness().await;
    assert!(!failed_probe.ready);
    assert!(
        failed_probe
            .checks
            .iter()
            .any(|check| check.name == "database" && check.critical && !check.ok)
    );
    assert!(!configured.is_open().await);
    let error = configured
        .pool()
        .await
        .err()
        .expect("URL must be configured");
    assert_eq!(error.kind(), ErrorKind::Connection);
    assert!(
        error
            .source()
            .unwrap()
            .to_string()
            .contains("DATABASE_URL is not set")
    );

    config.0.lock().unwrap().insert(
        "DATABASE_URL".to_owned(),
        SecretValue::new(disposable_postgres_url()),
    );
    config
        .0
        .lock()
        .unwrap()
        .insert("DATABASE_POOL_MAX".to_owned(), SecretValue::new("2"));
    let (first, second) = tokio::join!(configured.pool(), configured.pool());
    let first = first.unwrap();
    assert!(Arc::ptr_eq(&first, &second.unwrap()));
    assert!(configured.is_open().await);
    assert!(!process.readiness().await.ready);
    assert!(process.readiness().await.ready);

    configured.close().await;
    assert!(!configured.is_open().await);
    assert_eq!(
        first.query("SELECT 1", &[]).await.unwrap_err().kind(),
        ErrorKind::Connection
    );
    let ready = process.readiness().await;
    assert!(ready.ready);
    assert!(
        ready
            .checks
            .iter()
            .any(|check| check.name == "database" && check.critical && check.ok)
    );
    let reopened = configured.pool().await.unwrap();
    assert!(!Arc::ptr_eq(&first, &reopened));
    let shutdown = process.run_shutdown_hooks(None).await;
    assert!(
        shutdown
            .hooks
            .iter()
            .any(|hook| hook.name == "database-pool" && hook.ok)
    );
    assert!(!configured.is_open().await);
    assert_eq!(
        reopened.query("SELECT 1", &[]).await.unwrap_err().kind(),
        ErrorKind::Connection
    );
    unregister();
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_applies_session_timeouts_to_every_configured_pool_connection() {
    let url = disposable_postgres_url();
    let (events, reporter) = failures();
    let config = FixtureConfig(Values::from([(
        "DATABASE_POOL_MAX".into(),
        SecretValue::new("2"),
    )]));
    let database = Postgres::open_with_settings(
        &url,
        PostgresSettings {
            acquire_timeout: Duration::from_secs(2),
            ..PostgresSettings::from_config(&config).unwrap()
        },
        reporter,
    )
    .await
    .unwrap();
    let mut first = database.connect().await.unwrap();
    let mut second = database.connect().await.unwrap();
    for connection in [&mut first, &mut second] {
        let result = connection
            .query(
                "SELECT current_setting('statement_timeout') AS statement, \
                 current_setting('idle_in_transaction_session_timeout') AS idle",
                &[],
            )
            .await
            .unwrap();
        assert_eq!(result.rows[0]["statement"], Cell::Text("30s".into()));
        assert_eq!(result.rows[0]["idle"], Cell::Text("1min".into()));
    }
    let failure = match database.connect().await {
        Ok(_) => panic!("a third checkout exceeded the configured pool limit"),
        Err(error) => error,
    };
    assert_eq!(failure.kind(), ErrorKind::Connection);
    drop(first);
    assert!(database.connect().await.is_ok());
    drop(second);
    database.close().await;
    assert!(events.lock().unwrap().iter().any(|event| {
        event.operation == Operation::Connect && event.kind == ErrorKind::Connection
    }));
}

#[test]
fn postgres_config_accepts_only_positive_connection_limits_and_hides_bad_values() {
    assert_eq!(
        PostgresSettings::from_config(&FixtureConfig(Values::new())).unwrap(),
        PostgresSettings::default()
    );
    let settings = |limit: &str| {
        PostgresSettings::from_config(&FixtureConfig(Values::from([(
            "DATABASE_POOL_MAX".into(),
            SecretValue::new(limit),
        )])))
    };
    assert_eq!(settings("  ").unwrap(), PostgresSettings::default());
    assert_eq!(settings(" 12 ").unwrap().max_connections.get(), 12);
    for value in ["0", "-1", "2.5", "4294967296", "rust-invalid-limit"] {
        let error = settings(value).unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Connection);
        assert_eq!(
            error.source().unwrap().to_string(),
            "DATABASE_POOL_MAX must be a positive integer"
        );
    }
}

fn disposable_postgres_url() -> String {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL database URL");
    let url_parts =
        Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL test URL is invalid"));
    assert!(
        url_parts.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    url
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_setup_applies_scoped_files_and_continues_after_a_failed_file() {
    let url = disposable_postgres_url();
    let (events, reporter) = failures();
    let temp = Scratch::new();
    let scripts = temp.0.join("api").join("__setup__");
    std::fs::create_dir_all(&scripts).unwrap();
    std::fs::write(
        scripts.join("01-rust-create.sql"),
        r#"CREATE TABLE "molecule-database" (id INTEGER PRIMARY KEY, "molecule-user" TEXT NOT NULL);
           INSERT INTO "molecule-database" (id, "molecule-user") VALUES (1, 'molecule-password');"#,
    )
    .unwrap();
    std::fs::write(
        scripts.join("02-rust-broken.sql"),
        r#"BEGIN;
           INSERT INTO "molecule-database" (id, "molecule-user") VALUES (2, 'rust-rolled-back');
           INSERT INTO "molecule-database" (id, "molecule-user") VALUES (1, 'rust-conflict');
           COMMIT;"#,
    )
    .unwrap();
    std::fs::write(
        scripts.join("03-rust-later.sql"),
        r#"INSERT INTO "molecule-database" (id,"molecule-user") VALUES (3, E'molecule-password');"#,
    )
    .unwrap();
    std::fs::write(
        temp.0.join("rust-scoped-extra.sql"),
        r#"INSERT INTO "molecule-database" (id,"molecule-user") VALUES (4, $$molecule-password$$);"#,
    ).unwrap();
    let fixture = SecretValue::new("rust-literal-'\\value");
    let options = PostgresSetupOptions {
        database: Some("rust-setup-demo"),
        user: Some("rust-setup-column"),
        password: Some(&fixture),
        ..PostgresSetupOptions::new(&temp.0)
    };
    let failure = Postgres::setup(&url, options, reporter.clone())
        .await
        .unwrap_err();
    assert!(!format!("{failure:?}").contains(fixture.expose()));
    let PostgresSetupError::Files(failed) = failure else {
        panic!("expected one script failure")
    };
    assert_eq!(failed.len(), 1);
    assert!(failed[0].path.ends_with("02-rust-broken.sql"));
    assert_eq!(failed[0].error.code(), Some("23505"));
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event.operation == Operation::Migrate)
    );

    let database = Postgres::open(&url, reporter.clone()).await.unwrap();
    let read = r#"SELECT id, "rust-setup-column" AS content FROM "rust-setup-demo" ORDER BY id"#;
    let persisted = database.query(read, &[]).await.unwrap();
    assert_eq!(
        persisted
            .rows
            .iter()
            .map(|row| row["id"].clone())
            .collect::<Vec<_>>(),
        [Cell::Integer(1), Cell::Integer(3)]
    );
    assert!(
        persisted
            .rows
            .iter()
            .all(|row| row["content"] == Cell::Text(fixture.expose().into()))
    );

    Postgres::setup(
        &url,
        PostgresSetupOptions {
            pattern: "rust-scoped-extra.sql",
            database: Some("rust-setup-demo"),
            user: Some("rust-setup-column"),
            password: Some(&fixture),
            ..PostgresSetupOptions::new(&temp.0)
        },
        reporter.clone(),
    )
    .await
    .unwrap();
    let persisted = database.query(read, &[]).await.unwrap();
    assert_eq!(persisted.rows[2]["id"], Cell::Integer(4));
    assert_eq!(
        persisted.rows[2]["content"],
        Cell::Text("molecule-password".into())
    );
    assert!(matches!(
        Postgres::setup(
            &url,
            PostgresSetupOptions {
                pattern: "../*.sql",
                ..PostgresSetupOptions::new(&temp.0)
            },
            reporter
        )
        .await,
        Err(PostgresSetupError::Discovery(_))
    ));
    database.close().await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_bindings_metadata_errors_and_rollback() {
    let url = disposable_postgres_url();
    let (events, reporter) = failures();
    let database = Postgres::open(&url, reporter).await.unwrap();
    let parameters = [
        Parameter::Text("rust-first"),
        Parameter::Text("rust-second"),
    ];
    let result = database
        .query(
            "SELECT $2::text AS b, $$ $9 ? $$ AS quoted, $1::text AS a, $2::text AS c /* $122 */",
            &parameters,
        )
        .await
        .unwrap();
    assert_eq!(result.rows[0]["a"], Cell::Text("rust-first".into()));
    assert_eq!(result.rows[0]["b"], Cell::Text("rust-second".into()));
    assert_eq!(result.rows[0]["c"], result.rows[0]["b"]);
    assert_eq!(result.rows[0]["quoted"], Cell::Text(" $9 ? ".into()));
    assert_eq!(result.fields[0].data_type_id, Some(25));
    let empty = database
        .query(
            "SELECT $1 AS missing_id, $2::text AS supplied_label WHERE false",
            &[
                Parameter::Null(ParameterType::Uuid),
                Parameter::Text("rust-no-result"),
            ],
        )
        .await
        .unwrap();
    assert!(empty.rows.is_empty());
    assert_eq!(empty.row_count, Some(0));
    assert_eq!(empty.fields[0].name, "missing_id");
    assert!(empty.fields[0].is_postgres_uuid());
    assert_eq!(empty.fields[1].name, "supplied_label");
    assert_eq!(empty.fields[1].data_type_id, Some(25));

    let mut connection = database.connect().await.unwrap();
    connection
        .query(
            "SELECT $1 AS absent_id WHERE false",
            &[Parameter::Uuid(Uuid::nil())],
        )
        .await
        .unwrap();
    let retained = connection
        .query(
            "SELECT count(*) AS retained FROM pg_prepared_statements",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(retained.rows[0]["retained"], Cell::Integer(0));
    drop(connection);

    let table = format!("\"rust-{}\"", Uuid::new_v4());
    database
        .query(
            &format!("CREATE TABLE {table} (id BIGINT PRIMARY KEY, value TEXT NOT NULL)"),
            &[],
        )
        .await
        .unwrap();
    transactions(&database, &table, true).await;
    let failure = database
        .query(
            &format!("INSERT INTO {table} (id, value) VALUES (3, 'rust-sensitive-sql')"),
            &[],
        )
        .await
        .unwrap_err();
    assert_eq!(failure.kind(), ErrorKind::UniqueViolation);
    assert_eq!(failure.code(), Some("23505"));
    assert!(!format!("{failure:?}").contains("rust-sensitive-sql"));
    let mut transaction = database.begin().await.unwrap();
    transaction
        .query(
            &format!("ALTER TABLE {table} ADD COLUMN temporary INTEGER"),
            &[],
        )
        .await
        .unwrap();
    let result = transaction
        .query(&format!("SELECT * FROM {table} WHERE false"), &[])
        .await
        .unwrap();
    assert_eq!(result.fields[2].name, "temporary");
    transaction.rollback().await.unwrap();
    let after_rollback = database
        .query(&format!("SELECT * FROM {table} WHERE false"), &[])
        .await
        .unwrap();
    assert_eq!(after_rollback.fields.len(), 2);
    database
        .query(&format!("DROP TABLE {table}"), &[])
        .await
        .unwrap();
    database.close().await;
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event.operation == Operation::Query
                && event.code.as_deref() == Some("23505"))
    );
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_abandoned_manual_transactions_are_not_reused() {
    let database = Postgres::open_with_settings(
        &disposable_postgres_url(),
        PostgresSettings {
            max_connections: 1.try_into().unwrap(),
            ..PostgresSettings::default()
        },
        FailureReporter::default(),
    )
    .await
    .unwrap();
    let table = format!("\"rust-{}\"", Uuid::new_v4());
    database
        .query(
            &format!("CREATE TABLE {table} (id INTEGER PRIMARY KEY)"),
            &[],
        )
        .await
        .unwrap();
    let insert = format!("INSERT INTO {table} VALUES ($1)");
    for sql in [
        "BEGIN",
        "/* rust /* nested */ comment */ ; sTArT TRANSACTION",
    ] {
        let error = database.query(sql, &[]).await.unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Query);
        assert_eq!(error.code(), None);
    }
    let literal = database
        .query("SELECT $$BEGIN; START TRANSACTION$$ AS literal", &[])
        .await
        .unwrap();
    assert_eq!(
        literal.rows[0]["literal"],
        Cell::Text("BEGIN; START TRANSACTION".into())
    );
    let mut connection = database.connect().await.unwrap();
    connection
        .query("-- rust manual transaction\nBEGIN WORK", &[])
        .await
        .unwrap();
    connection
        .query(&insert, &[Parameter::Integer(1)])
        .await
        .unwrap();
    drop(connection);
    let read = format!("SELECT id FROM {table} ORDER BY id");
    assert!(database.query(&read, &[]).await.unwrap().rows.is_empty());

    let mut connection = database.connect().await.unwrap();
    connection.query("START TRANSACTION", &[]).await.unwrap();
    connection
        .query(&insert, &[Parameter::Integer(2)])
        .await
        .unwrap();
    assert!(
        connection
            .query(&insert, &[Parameter::Integer(2)])
            .await
            .is_err()
    );
    drop(connection);
    assert!(database.query(&read, &[]).await.unwrap().rows.is_empty());

    let mut connection = database.connect().await.unwrap();
    connection.query("BEGIN", &[]).await.unwrap();
    connection
        .query(&insert, &[Parameter::Integer(3)])
        .await
        .unwrap();
    connection.query("COMMIT", &[]).await.unwrap();
    drop(connection);
    assert_eq!(
        database.query(&read, &[]).await.unwrap().rows[0]["id"],
        Cell::Integer(3)
    );
    database
        .query(&format!("DROP TABLE {table}"), &[])
        .await
        .unwrap();
    database.close().await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_rejects_commit_after_an_aborted_transaction() {
    let (events, reporter) = failures();
    let database = Postgres::open(&disposable_postgres_url(), reporter)
        .await
        .unwrap();
    let table = format!("\"rust-{}\"", Uuid::new_v4());
    database
        .query(
            &format!("CREATE TABLE {table} (id BIGINT PRIMARY KEY)"),
            &[],
        )
        .await
        .unwrap();
    let insert = format!("INSERT INTO {table} VALUES ($1)");
    let one = [Parameter::Integer(1)];
    let two = [Parameter::Integer(2)];
    let mut transaction = database.begin().await.unwrap();
    transaction.query(&insert, &one).await.unwrap();
    assert_eq!(
        transaction.query(&insert, &one).await.unwrap_err().code(),
        Some("23505")
    );
    let error = transaction.commit().await.unwrap_err();
    assert_eq!(error.code(), Some("25P02"));
    assert!(error.source().is_some());

    let mut outer = database.begin().await.unwrap();
    outer.query(&insert, &two).await.unwrap();
    let mut nested = outer.begin_nested().await.unwrap();
    nested.query(&insert, &one).await.unwrap();
    assert_eq!(
        nested.query(&insert, &two).await.unwrap_err().code(),
        Some("23505")
    );
    assert_eq!(nested.commit().await.unwrap_err().code(), Some("25P02"));
    outer.commit().await.unwrap();
    let result = database
        .query(&format!("SELECT id FROM {table}"), &[])
        .await
        .unwrap();
    assert_eq!(result.rows.len(), 1);
    assert_eq!(result.rows[0]["id"], Cell::Integer(2));
    database
        .query(&format!("DROP TABLE {table}"), &[])
        .await
        .unwrap();
    database.close().await;
    assert_eq!(
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| event.operation == Operation::Commit
                && event.code.as_deref() == Some("25P02"))
            .count(),
        2
    );
}

#[cfg(feature = "mysql")]
#[test]
fn mysql_migration_preflight_reports_only_unsupported_real_constraints() {
    use molecule_api::database::{
        migration::MigrationPlan,
        sql_compatibility::{SqlFeature, SqlSupport},
    };
    use molecule_api_sqlx::{Mysql, MysqlMigrationRestriction};

    let scratch = Scratch::new();
    for (file, sql) in [
        (
            "010.sql",
            r#"
          -- CREATE UNIQUE INDEX mistaken ON account (label) WHERE active;
          CREATE UNIQUE INDEX "named WHERE" ON account (label);
          CREATE INDEX allowed ON account (label) WHERE active;
          INSERT INTO statements VALUES ($fixture$CREATE UNIQUE INDEX x ON y (z) WHERE test$fixture$);
          CREATE TABLE comment_check (note TEXT DEFAULT 'ON DELETE SET DEFAULT');
        "#,
        ),
        (
            "020.sql",
            "CREATE TABLE customer (id BIGINT REFERENCES parent(id) ON UPDATE SET DEFAULT);",
        ),
        (
            "030.sql",
            "CREATE UNIQUE INDEX IF NOT EXISTS partial ON account (label) WHERE active AND label = 'rust-fixture-text';",
        ),
    ] {
        std::fs::write(scratch.0.join(file), sql).unwrap();
    }
    let plan = MigrationPlan::load(&scratch.0, None).unwrap();
    let capabilities = Mysql::sql_capabilities();
    assert_eq!(
        capabilities[&SqlFeature::FkReferentialAction].support,
        SqlSupport::Native
    );
    assert_eq!(
        capabilities[&SqlFeature::PartialIndex].support,
        SqlSupport::Translated
    );
    assert_eq!(
        capabilities[&SqlFeature::UniquePartialIndex].support,
        SqlSupport::Unsupported
    );
    let issues = Mysql::migration_issues(&plan);
    assert_eq!(issues.len(), 2);
    assert_eq!(issues[0].file, "020.sql");
    assert_eq!(
        issues[0].restriction,
        MysqlMigrationRestriction::SetDefaultReferentialAction
    );
    assert_eq!(
        issues[0].restriction.feature(),
        SqlFeature::FkReferentialAction
    );
    assert_eq!(issues[1].file, "030.sql");
    assert_eq!(
        issues[1].restriction.feature(),
        SqlFeature::UniquePartialIndex
    );
    assert!(!format!("{issues:?}").contains("rust-fixture-text"));
    assert!(!issues[1].to_string().contains("rust-fixture-text"));
}

#[cfg(feature = "mysql")]
#[tokio::test]
#[ignore = "requires the loopback MYSQL_URL to select a disposable rust-* database"]
async fn mysql_environment_opens_the_configured_isolated_database() {
    use molecule_api_sqlx::Mysql;

    let endpoint = std::env::var("MYSQL_URL").expect("configure the isolated MySQL URL");
    let endpoint = Url::parse(&endpoint).unwrap_or_else(|_| panic!("invalid MySQL test URL"));
    assert!(matches!(
        endpoint.host_str(),
        Some("127.0.0.1" | "localhost")
    ));
    let name = endpoint.path().trim_start_matches('/');
    assert!(name.starts_with("rust-"));
    let database = Mysql::from_environment(FailureReporter::default())
        .await
        .unwrap();
    let result = database
        .query("SELECT DATABASE() AS current_name", &[])
        .await
        .unwrap();
    assert_eq!(result.rows[0]["current_name"], Cell::Text(name.into()));
}

#[cfg(feature = "mysql")]
#[tokio::test]
#[ignore = "requires a disposable MySQL database named rust-* in MOLECULE_TEST_MYSQL_URL"]
async fn mysql_bindings_session_modes_errors_and_rollback() {
    use molecule_api_sqlx::Mysql;

    let url = std::env::var("MOLECULE_TEST_MYSQL_URL").expect("set the disposable MySQL URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("the MySQL test URL is invalid"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let (events, reporter) = failures();
    let database = Mysql::open(&url, reporter).await.unwrap();
    let parameters = [
        Parameter::Text("rust-first"),
        Parameter::Text("rust-second"),
    ];
    let result = database
        .query(
            "SELECT $2 AS b, '$9 ?' AS quoted, $1 AS a, $2 AS c /* $122 */ -- $20",
            &parameters,
        )
        .await
        .unwrap();
    assert_eq!(result.rows[0]["a"], Cell::Text("rust-first".into()));
    assert_eq!(result.rows[0]["b"], Cell::Text("rust-second".into()));
    assert_eq!(result.rows[0]["c"], result.rows[0]["b"]);
    assert_eq!(result.rows[0]["quoted"], Cell::Text("$9 ?".into()));
    for sql in [
        "SELECT (2 /*!00000 + $1 */ /*!99999 + $9 */) AS id",
        "SELECT (2 /*!00000 + ? */) AS id",
    ] {
        let result = database.query(sql, &[Parameter::Integer(4)]).await.unwrap();
        assert_eq!(result.rows[0]["id"], Cell::Integer(6));
    }
    for (statement, values) in [
        ("SELECT $1", &parameters[..]),
        ("SELECT $0", &parameters[..1]),
        ("SELECT $2", &parameters[..1]),
        ("SELECT $1, ?", &parameters[..]),
    ] {
        assert_eq!(
            database.query(statement, values).await.unwrap_err().kind(),
            ErrorKind::InvalidParameters
        );
    }
    assert_eq!(
        database
            .query("/* comment */ BEGIN", &[])
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Query
    );

    let mut connection = database.connect().await.unwrap();
    connection
        .query(
            "SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES,ANSI_QUOTES'",
            &[],
        )
        .await
        .unwrap();
    let result = connection
        .query(
            r#"SELECT 'C:\' AS path, CAST($1 AS SIGNED) AS "$alias""#,
            &[Parameter::Integer(4)],
        )
        .await
        .unwrap();
    assert_eq!(result.rows[0]["path"], Cell::Text("C:\\".into()));
    assert_eq!(result.rows[0]["$alias"], Cell::Integer(4));
    connection.query("SET autocommit = 0", &[]).await.unwrap();
    let identity = connection
        .query("SELECT CONNECTION_ID() AS id", &[])
        .await
        .unwrap();
    drop(connection);
    let mut reused = false;
    for _ in 0..20 {
        let result = database
            .query(
                "SELECT CONNECTION_ID() AS id, @@SESSION.autocommit AS enabled",
                &[],
            )
            .await
            .unwrap();
        assert!(matches!(
            result.rows[0]["enabled"],
            Cell::Integer(1) | Cell::Boolean(true)
        ));
        if result.rows[0]["id"] == identity.rows[0]["id"] {
            reused = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(reused, "the pool did not reuse the previous checkout");

    let table = format!("`rust-{}`", Uuid::new_v4());
    database
        .query(
            &format!(
                "CREATE TABLE {table} (id BIGINT PRIMARY KEY, value TEXT NOT NULL) ENGINE=InnoDB"
            ),
            &[],
        )
        .await
        .unwrap();
    transactions(&database, &table, false).await;
    let failure = database
        .query(
            &format!("INSERT INTO {table} VALUES (3, 'rust-sensitive-sql')"),
            &[],
        )
        .await
        .unwrap_err();
    assert_eq!(failure.kind(), ErrorKind::UniqueViolation);
    assert_eq!(failure.code(), Some("23000"));
    assert!(failure.source().is_some());
    assert!(!format!("{failure:?}").contains("rust-sensitive-sql"));
    database
        .query(&format!("DROP TABLE {table}"), &[])
        .await
        .unwrap();
    database.close().await;
    assert!(events.lock().unwrap().iter().any(|event| {
        event.operation == Operation::Query && event.code.as_deref() == Some("23000")
    }));
}

#[cfg(feature = "mysql")]
#[tokio::test]
#[ignore = "requires a disposable MySQL database named rust-* in MOLECULE_TEST_MYSQL_URL"]
async fn mysql_migrator_translates_constraints_and_resumes_after_a_known_failure() {
    use molecule_api::database::migration::{MigrationError, MigrationPlan, Migrator};
    use molecule_api_sqlx::Mysql;
    use serde_json::json;

    let url = std::env::var("MOLECULE_TEST_MYSQL_URL").expect("set the disposable MySQL URL");
    let mut target = Url::parse(&url).unwrap_or_else(|_| panic!("the MySQL test URL is invalid"));
    assert!(
        target.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let admin = Mysql::open(&url, FailureReporter::default()).await.unwrap();
    let name = format!("rust-migrate-{}", Uuid::new_v4());
    admin
        .query(&format!("CREATE DATABASE `{name}`"), &[])
        .await
        .unwrap();
    target.set_path(&format!("/{name}"));

    let outcome = tokio::spawn(async move {
        let database = Mysql::open(target.as_str(), FailureReporter::default()).await.unwrap();
        let scratch = Scratch::new();
        let full_path = scratch.0.join("001.sql");
        std::fs::write(&full_path, r#"
            CREATE TABLE IF NOT EXISTS "rust-must-not-exist" (id INTEGER);
            CREATE UNIQUE INDEX "rust-refused" ON "rust-must-not-exist" (id) WHERE id > 0;
        "#).unwrap();
        let plan = MigrationPlan::load(&scratch.0, Some("rust-app")).unwrap();
        assert!(matches!(database.migrate(&plan).await, Err(MigrationError::UnsupportedSql { .. })));
        assert!(database.query("SHOW TABLES", &[]).await.unwrap().rows.is_empty());

        std::fs::write(&full_path, r#"
            BEGIN;
            CREATE TABLE IF NOT EXISTS "rust-parent" (
              "id" UUID NOT NULL DEFAULT gen_random_uuid(),
              "label" VARCHAR(80) NOT NULL,
              PRIMARY KEY ("id")
            );
            CREATE TABLE IF NOT EXISTS "rust-child" (
              "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
              "owner" UUID CONSTRAINT "rust-child-owner-fk" REFERENCES "rust-parent" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
              "description" TEXT NOT NULL DEFAULT 'UUID and REFERENCES; are fixture text',
              "data" JSONB NOT NULL DEFAULT '{"active": true}'::jsonb,
              "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS "rust-owner-index" ON "rust-child" USING BTREE ("owner") WHERE "owner" IS NOT NULL;
            CREATE INDEX IF NOT EXISTS "rust-owner-index" ON "rust-child" ("owner");
            ALTER TABLE "rust-child" ADD COLUMN IF NOT EXISTS "revision" VARCHAR(10) NOT NULL DEFAULT 'rust-v1';
            ALTER TABLE "rust-child" ADD COLUMN IF NOT EXISTS "revision" VARCHAR(10) NOT NULL DEFAULT 'rust-v1';
            INSERT INTO "rust-parent" ("label") VALUES ('rust-primary');
            INSERT INTO "rust-child" ("owner") SELECT "id" FROM "rust-parent" WHERE "label" = 'rust-primary';
            COMMIT;
        "#).unwrap();
        let plan = MigrationPlan::load(&scratch.0, Some("rust-app")).unwrap();
        let (one, two) = tokio::join!(database.migrate(&plan), database.migrate(&plan));
        let one = one.unwrap();
        let two = two.unwrap();
        assert_eq!(one.applied.iter().chain(&two.applied).collect::<Vec<_>>(), ["rust-app/001.sql"]);
        assert_eq!(one.skipped.iter().chain(&two.skipped).collect::<Vec<_>>(), ["rust-app/001.sql"]);

        let child = database.query("SELECT id, owner, description, data, revision, createdAt FROM `rust-child`", &[]).await.unwrap();
        assert_eq!(child.rows.len(), 1);
        let child = &child.rows[0];
        assert!(matches!(&child["id"], Cell::Text(value) if Uuid::parse_str(value).is_ok()));
        assert!(matches!(&child["owner"], Cell::Text(value) if Uuid::parse_str(value).is_ok()));
        assert!(matches!(&child["createdAt"], Cell::Text(value) if chrono::DateTime::parse_from_rfc3339(value).is_ok()));
        assert_eq!(child["description"], Cell::Text("UUID and REFERENCES; are fixture text".into()));
        assert_eq!(child["data"], Cell::Json(json!({"active": true})));
        assert_eq!(child["revision"], Cell::Text("rust-v1".into()));
        let index = database.query("SHOW INDEX FROM `rust-child` WHERE Key_name = 'rust-owner-index'", &[]).await.unwrap();
        assert_eq!(index.rows.len(), 1);

        let missing = Uuid::new_v4().to_string();
        let retry = format!(r#"
            CREATE TABLE IF NOT EXISTS "rust-checkpoint" ("id" INTEGER PRIMARY KEY);
            INSERT INTO "rust-checkpoint" VALUES (24);
            INSERT INTO "rust-child" ("owner") VALUES ('{missing}');
        "#);
        let retry_file = scratch.0.join("002.sql");
        std::fs::write(&retry_file, &retry).unwrap();
        let plan = MigrationPlan::load(&scratch.0, Some("rust-app")).unwrap();
        let refused = database.migrate(&plan).await.unwrap_err();
        assert!(matches!(&refused, MigrationError::WriteFile { source, .. } if source.kind() == ErrorKind::ForeignKeyViolation));
        assert!(!format!("{refused:?}").contains(&missing));
        std::fs::write(&retry_file, format!("{retry}\n-- modified while incomplete")).unwrap();
        let edited = MigrationPlan::load(&scratch.0, Some("rust-app")).unwrap();
        assert!(matches!(database.migrate(&edited).await, Err(MigrationError::ChangedInProgress { .. })));
        std::fs::write(&retry_file, &retry).unwrap();
        database.query("UPDATE `rust-parent` SET id = ? WHERE label = 'rust-primary'", &[Parameter::Text(&missing)]).await.unwrap();
        let cascaded = database.query("SELECT owner FROM `rust-child`", &[]).await.unwrap();
        assert_eq!(cascaded.rows[0]["owner"], Cell::Text(missing.clone()));
        assert_eq!(database.migrate(&plan).await.unwrap().applied, ["rust-app/002.sql"]);
        assert_eq!(database.query("SELECT id FROM `rust-checkpoint`", &[]).await.unwrap().rows.len(), 1);
        database.query("DELETE FROM `rust-parent` WHERE id = ?", &[Parameter::Text(&missing)]).await.unwrap();
        let children = database.query("SELECT owner FROM `rust-child`", &[]).await.unwrap();
        assert_eq!(children.rows.len(), 2);
        assert!(children.rows.iter().all(|child| child["owner"] == Cell::Null));
        assert!(database.query("SELECT `file` FROM `_molecule_migration_progress`", &[]).await.unwrap().rows.is_empty());
        database.close().await;
    }).await;

    admin
        .query(&format!("DROP DATABASE `{name}`"), &[])
        .await
        .unwrap();
    admin.close().await;
    outcome.unwrap();
}

#[cfg(feature = "mysql")]
#[tokio::test]
#[ignore = "requires a disposable MySQL database named rust-* in MOLECULE_TEST_MYSQL_URL"]
async fn mysql_provisions_the_selected_database_for_concurrent_migration_startup() {
    use molecule_api::database::migration::{MigrationPlan, Migrator};
    use molecule_api_sqlx::Mysql;

    let url = std::env::var("MOLECULE_TEST_MYSQL_URL").expect("set the disposable MySQL URL");
    let mut target = Url::parse(&url).unwrap_or_else(|_| panic!("the MySQL test URL is invalid"));
    assert!(
        target.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let admin = Mysql::open(&url, FailureReporter::default()).await.unwrap();
    let name = format!("rust-mysql-provision-{}", Uuid::new_v4());
    target.set_path(&format!("/{name}"));
    let expected_schema = name.clone();

    let outcome = tokio::spawn(async move {
        let reporter = FailureReporter::default();
        assert!(
            Mysql::open(target.as_str(), reporter.clone())
                .await
                .is_err()
        );
        let (first, second) = tokio::join!(
            Mysql::open_for_migrations(target.as_str(), reporter.clone()),
            Mysql::open_for_migrations(target.as_str(), reporter),
        );
        let first = first.unwrap();
        let second = second.unwrap();
        for database in [&first, &second] {
            let query = database
                .query("SELECT DATABASE() AS name", &[])
                .await
                .unwrap();
            assert_eq!(query.rows[0]["name"], Cell::Text(expected_schema.clone()));
        }
        let scratch = Scratch::new();
        std::fs::write(
            scratch.0.join("001.sql"),
            r#"
            CREATE TABLE "rust-startup" ("id" INTEGER PRIMARY KEY);
            INSERT INTO "rust-startup" VALUES (7);
        "#,
        )
        .unwrap();
        let plan = MigrationPlan::load(&scratch.0, Some("rust-app")).unwrap();
        let (first_migration, second_migration) =
            tokio::join!(first.migrate(&plan), second.migrate(&plan));
        let first_result = first_migration.unwrap();
        let second_result = second_migration.unwrap();
        assert_eq!(
            first_result
                .applied
                .iter()
                .chain(&second_result.applied)
                .collect::<Vec<_>>(),
            ["rust-app/001.sql"]
        );
        assert_eq!(
            first_result
                .skipped
                .iter()
                .chain(&second_result.skipped)
                .collect::<Vec<_>>(),
            ["rust-app/001.sql"]
        );
        assert_eq!(
            second
                .query("SELECT id FROM `rust-startup`", &[])
                .await
                .unwrap()
                .rows[0]["id"],
            Cell::Integer(7)
        );
        first.close().await;
        second.close().await;
    })
    .await;

    admin
        .query(&format!("DROP DATABASE IF EXISTS `{name}`"), &[])
        .await
        .unwrap();
    admin.close().await;
    outcome.unwrap();
}

#[cfg(feature = "mysql")]
#[tokio::test]
#[ignore = "requires a disposable MySQL database named rust-* in MOLECULE_TEST_MYSQL_URL"]
async fn mysql_data_store_uses_portable_filters_projections_and_scoped_counts() {
    use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
    use molecule_api_sqlx::Mysql;
    use std::num::NonZeroU32;

    let url = std::env::var("MOLECULE_TEST_MYSQL_URL").expect("set the disposable MySQL URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("the MySQL test URL is invalid"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Arc::new(Mysql::open(&url, FailureReporter::default()).await.unwrap());
    let name = format!("rust-store-{}", Uuid::new_v4());
    let raw = format!("`{name}`");
    let table = Identifier::new(name).unwrap();
    database.query(&format!("CREATE TABLE {raw} (id INT PRIMARY KEY, `group` VARCHAR(36) COLLATE utf8mb4_bin NOT NULL, `label` VARCHAR(36) COLLATE utf8mb4_bin, n INT NOT NULL, `bytes` VARBINARY(12) NOT NULL)"), &[]).await.unwrap();
    let connection = database.clone();
    let fixture_table = raw.clone();

    let outcome = tokio::spawn(async move {
        for (id, group, label, n) in [
            (1, "rust-one", Parameter::Text("Rust%Label"), 30),
            (2, "rust-one", Parameter::Text("rustXlabel"), 20),
            (
                3,
                "rust-two",
                Parameter::Null(molecule_api::database::ParameterType::Text),
                10,
            ),
        ] {
            connection
                .query(
                    &format!("INSERT INTO {fixture_table} VALUES (?, ?, ?, ?, ?)"),
                    &[
                        Parameter::Integer(id),
                        Parameter::Text(group),
                        label,
                        Parameter::Integer(n),
                        Parameter::Bytes(b"rust-one"),
                    ],
                )
                .await
                .unwrap();
        }
        let store = DataStore::new(connection.clone());
        let id = Identifier::new("id").unwrap();
        let label = Identifier::new("label").unwrap();
        let group = Identifier::new("group").unwrap();
        let n = Identifier::new("n").unwrap();
        let order = [Order {
            column: n.clone(),
            descending: true,
        }];
        let filter = |column: &Identifier, comparison| {
            [Filter {
                column: column.clone(),
                comparison,
            }]
        };
        let matches = filter(&label, Comparison::Like("rust%LABEL"));
        assert_eq!(store.count(&table, &matches).await.unwrap(), 2);
        let literal = filter(&label, Comparison::ILike("%lAbEl"));
        let projected = store
            .project(
                &table,
                &[id.clone(), group.clone(), Identifier::new("bytes").unwrap()],
                &literal,
            )
            .await
            .unwrap();
        assert_eq!(projected.len(), 1);
        assert_eq!(projected[0]["id"], Cell::Integer(1));
        assert_eq!(projected[0]["group"], Cell::Text("rust-one".into()));
        assert_eq!(projected[0]["bytes"], Cell::Bytes(b"rust-one".to_vec()));
        assert_eq!(
            store
                .count(&table, &filter(&label, Comparison::Like(r"rust\%label")))
                .await
                .unwrap(),
            1
        );
        assert_eq!(
            store
                .count(&table, &filter(&label, Comparison::NotIn(&[])))
                .await
                .unwrap(),
            3
        );
        assert_eq!(
            store
                .count(&table, &filter(&label, Comparison::In(&[])))
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            store
                .count(&table, &filter(&label, Comparison::IsNull))
                .await
                .unwrap(),
            1
        );
        let page = |offset| Page {
            limit: NonZeroU32::MIN,
            offset,
        };
        let (records, total) = store
            .find_many_with_count(&table, &matches, &order, page(1))
            .await
            .unwrap();
        assert_eq!(total, 2);
        assert_eq!(records[0]["id"], Cell::Integer(2));
        let (records, total) = store
            .find_many_with_count(&table, &matches, &order, page(9))
            .await
            .unwrap();
        assert_eq!(total, 2);
        assert!(records.is_empty());
        assert_eq!(
            store
                .count_by(&table, &group, &[])
                .await
                .unwrap()
                .into_iter()
                .collect::<Vec<_>>(),
            [("rust-one".into(), 2), ("rust-two".into(), 1)]
        );

        let mut transaction = connection.begin().await.unwrap();
        let scoped = DataStore::in_transaction(transaction.as_mut());
        let second = filter(&id, Comparison::Equal(Parameter::Integer(2)));
        assert_eq!(
            scoped
                .update_count(&table, &second, &[(n.clone(), Parameter::Integer(90))])
                .await
                .unwrap(),
            1
        );
        assert_eq!(
            scoped
                .find_by_id(&table, Parameter::Integer(2))
                .await
                .unwrap()
                .unwrap()["n"],
            Cell::Integer(90)
        );
        assert!(scoped.delete_count(&table, &[]).await.is_err());
        assert!(
            scoped
                .update_count(&table, &[], &[(n, Parameter::Integer(80))])
                .await
                .is_err()
        );
        drop(scoped);
        transaction.rollback().await.unwrap();
        assert_eq!(
            store
                .find_by_id(&table, Parameter::Integer(2))
                .await
                .unwrap()
                .unwrap()["n"],
            Cell::Integer(20)
        );
        assert_eq!(store.delete_count(&table, &second).await.unwrap(), 1);
        assert_eq!(store.count(&table, &[]).await.unwrap(), 2);
    })
    .await;

    database
        .query(&format!("DROP TABLE {raw}"), &[])
        .await
        .unwrap();
    database.close().await;
    outcome.unwrap();
}

#[cfg(feature = "mysql")]
#[tokio::test]
#[ignore = "requires a disposable MySQL database named rust-* in MOLECULE_TEST_MYSQL_URL"]
async fn mysql_data_store_returns_inserted_updated_and_deleted_rows_in_one_transaction() {
    use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier};
    use molecule_api_sqlx::Mysql;

    let url = std::env::var("MOLECULE_TEST_MYSQL_URL").expect("set the disposable MySQL URL");
    let mut target = Url::parse(&url).unwrap_or_else(|_| panic!("the MySQL test URL is invalid"));
    assert!(
        target.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let admin = Mysql::open(&url, FailureReporter::default()).await.unwrap();
    let name = format!("rust-mutations-{}", Uuid::new_v4());
    target.set_path(&format!("/{name}"));

    let outcome = tokio::spawn(async move {
        let database = Arc::new(Mysql::open_for_migrations(target.as_str(), FailureReporter::default()).await.unwrap());
        let table = Identifier::new("rust-items").unwrap();
        let sequence = Identifier::new("rust-sequence").unwrap();
        let composite = Identifier::new("rust-edges").unwrap();
        for sql in [
            "CREATE TABLE `rust-items` (id CHAR(36) COLLATE utf8mb4_bin PRIMARY KEY, label VARCHAR(64) COLLATE utf8mb4_bin UNIQUE NOT NULL, n INTEGER NOT NULL DEFAULT 0)",
            "CREATE TABLE `rust-sequence` (id BIGINT AUTO_INCREMENT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 9)",
            "CREATE TABLE `rust-edges` (parent INTEGER NOT NULL, child INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 2, PRIMARY KEY (parent, child))",
        ] {
            database.query(sql, &[]).await.unwrap();
        }
        let store = DataStore::new(database.clone());
        let label = Identifier::new("label").unwrap();
        let n = Identifier::new("n").unwrap();
        let first_fields = [(label.clone(), Parameter::Text("rust-item-one"))];
        let first = store.create(&table, &first_fields, &[]).await.unwrap().unwrap();
        let Cell::Text(first_id) = &first["id"] else { panic!("expected the generated UUID") };
        assert!(Uuid::parse_str(first_id).is_ok());
        assert_eq!(first["label"], Cell::Text("rust-item-one".into()));
        assert_eq!(first["n"], Cell::Integer(0));
        assert!(store.create(&table, &first_fields, std::slice::from_ref(&label)).await.unwrap().is_none());
        assert_eq!(store.create(&table, &first_fields, &[]).await.unwrap_err().kind(), ErrorKind::UniqueViolation);
        assert_eq!(store.create(&table, &first_fields, std::slice::from_ref(&n)).await.unwrap_err().kind(), ErrorKind::InvalidParameters);
        assert!(store.create(&table, &[(label.clone(), Parameter::Text("rust-item-two"))], &[]).await.unwrap().is_some());

        let filters = [Filter { column: n.clone(), comparison: Comparison::Equal(Parameter::Integer(0)) }];
        let changed = store.update_where(&table, &filters, &[(n.clone(), Parameter::Integer(42))]).await.unwrap();
        assert_eq!(changed.len(), 2);
        assert!(changed.iter().all(|row| row["n"] == Cell::Integer(42)));
        assert!(store.update_where(&table, &filters, &[(n.clone(), Parameter::Integer(99))]).await.unwrap().is_empty());
        assert_eq!(store.update_by_id(&table, Parameter::Text(first_id), &[]).await.unwrap().unwrap()["n"], Cell::Integer(42));
        assert_eq!(store.delete_where(&table, &[]).await.unwrap_err().kind(), ErrorKind::InvalidParameters);

        let mut transaction = database.begin().await.unwrap();
        {
            let scoped = DataStore::in_transaction(transaction.as_mut());
            let deleted = scoped.delete_by_id(&table, Parameter::Text(first_id)).await.unwrap().unwrap();
            assert_eq!(deleted["label"], Cell::Text("rust-item-one".into()));
            assert!(scoped.find_by_id(&table, Parameter::Text(first_id)).await.unwrap().is_none());
        }
        transaction.rollback().await.unwrap();
        assert!(store.find_by_id(&table, Parameter::Text(first_id)).await.unwrap().is_some());

        let generated = store.create(&sequence, &[], &[]).await.unwrap().unwrap();
        assert_eq!(generated["id"], Cell::Integer(1));
        assert_eq!(generated["n"], Cell::Integer(9));
        let generated = store.create(&sequence, &[(Identifier::new("id").unwrap(), Parameter::Null(molecule_api::database::ParameterType::Integer))], &[]).await.unwrap().unwrap();
        assert_eq!(generated["id"], Cell::Integer(2));
        let parent = Identifier::new("parent").unwrap();
        let child = Identifier::new("child").unwrap();
        let edge = store.create(&composite, &[(parent.clone(), Parameter::Integer(1)), (child.clone(), Parameter::Integer(2))], &[]).await.unwrap().unwrap();
        assert_eq!(edge["n"], Cell::Integer(2));
        let edge_filter = [Filter { column: parent, comparison: Comparison::Equal(Parameter::Integer(1)) }];
        let updated = store.update_where(&composite, &edge_filter, &[(child, Parameter::Integer(3))]).await.unwrap();
        assert_eq!(updated[0]["child"], Cell::Integer(3));
        let removed = store.delete_where(&composite, &edge_filter).await.unwrap();
        assert_eq!(removed, updated);
        database.close().await;
    }).await;

    admin
        .query(&format!("DROP DATABASE IF EXISTS `{name}`"), &[])
        .await
        .unwrap();
    admin.close().await;
    outcome.unwrap();
}

#[tokio::test]
async fn postgres_configured_pool_capabilities_lifecycle_and_local_url_contract() {
    use molecule_api::{
        bond::Registry,
        config::{ConfigProvider, Values},
        database::sql_compatibility::{SqlFeature, SqlSupport},
        process_lifecycle::{LifecycleClient, PROCESS_LIFECYCLE},
        secrets::SecretValue,
    };
    use molecule_api_process_lifecycle_axum::Lifecycle;
    use molecule_api_sqlx::{ConfiguredPostgresPool, Postgres, is_local_url};

    // SQL capabilities declare all 3 features Native.
    let caps = Postgres::sql_capabilities();
    for feature in [
        SqlFeature::FkReferentialAction,
        SqlFeature::PartialIndex,
        SqlFeature::UniquePartialIndex,
    ] {
        assert_eq!(caps[&feature].support, SqlSupport::Native);
    }

    // is_local_url parity checks.
    assert!(is_local_url("postgres://u:p@localhost:5432/app"));
    assert!(is_local_url("postgres://u:p@127.0.0.1:5432/app"));
    assert!(is_local_url("postgres://u:p@[::1]:5432/app"));
    assert!(is_local_url(
        "postgres://u:p@db.example.test/app?sslmode=disable"
    ));
    assert!(is_local_url("postgres://u:p@db.example.test/app?host=/tmp"));
    assert!(!is_local_url("postgres://u:p@db.example.test:5432/app"));

    // ConfiguredPostgresPool missing DATABASE_URL fails fast with ConfigNotConfigured without opening.
    struct EmptyConfig;
    impl ConfigProvider for EmptyConfig {
        fn get(&self, _: &str) -> Option<SecretValue> {
            None
        }
        fn get_all(&self) -> Values {
            Values::new()
        }
    }
    let configured = Arc::new(ConfiguredPostgresPool::new(
        Arc::new(EmptyConfig),
        FailureReporter::default(),
    ));
    assert!(!configured.is_open().await);
    let err = configured.pool().await.err().unwrap();
    assert_eq!(err.kind(), ErrorKind::Connection);
    let source = std::error::Error::source(&err)
        .expect("missing DATABASE_URL carries ConfigNotConfigured source");
    assert!(
        source.to_string().contains("DATABASE_URL"),
        "unexpected source: {source}"
    );
    assert!(!configured.is_open().await);

    // register_lifecycle registers readiness + shutdown without eagerly opening; close() does not open.
    let registry = Registry::default();
    let lifecycle_provider = Arc::new(Lifecycle::default());
    registry.bond(PROCESS_LIFECYCLE, lifecycle_provider.clone());
    let client = LifecycleClient::new(&registry);
    let unregister = configured.register_lifecycle(&client);
    assert!(!configured.is_open().await);
    configured.close().await;
    assert!(!configured.is_open().await);
    unregister();

    // SQLite pool reports real PoolStats via shared adapter implement_pool!.
    let sqlite = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let stats = sqlite.stats().expect("pool stats populated");
    assert!(stats.total >= 1);
    sqlite.close().await;
}

#[cfg(feature = "mysql")]
#[tokio::test]
async fn mysql_ddl_translation_read_only_inspection_secrets_and_configured_pool_contract() {
    use molecule_api::{
        bond::Registry,
        config::{ConfigProvider, Values},
        database::sql_compatibility::{SqlFeature, SqlSupport},
        process_lifecycle::{LifecycleClient, PROCESS_LIFECYCLE},
        secrets::{Definitions, SecretValue},
    };
    use molecule_api_process_lifecycle_axum::Lifecycle;
    use molecule_api_sqlx::{
        ConfiguredMysqlPool, Mysql, is_read_only_mysql_statement, translate_ddl_to_mysql,
    };

    // Secret registration matches TypeScript secrets.ts.
    let definitions = Definitions::default();
    Mysql::register_secrets(&definitions);
    let secret = definitions.get("MYSQL_URL").unwrap();
    assert!(secret.required);
    assert_eq!(
        secret.example.as_deref(),
        Some("mysql://user:pass@localhost:3306/myapp")
    );

    // SQL capabilities match TypeScript capabilities.ts.
    let caps = Mysql::sql_capabilities();
    assert_eq!(
        caps[&SqlFeature::FkReferentialAction].support,
        SqlSupport::Native
    );
    assert_eq!(
        caps[&SqlFeature::PartialIndex].support,
        SqlSupport::Translated
    );
    assert_eq!(
        caps[&SqlFeature::UniquePartialIndex].support,
        SqlSupport::Unsupported
    );

    // Postgres->MySQL DDL translation rules: types, UUID default, temporal default, general ::casts,
    // inline REFERENCES hoisting, partial non-unique index stripping, functional index dropping.
    let ddl = r#"
        CREATE TABLE IF NOT EXISTS "items" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            "owner_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
            "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "day" DATE NOT NULL DEFAULT CURRENT_DATE,
            "payload" JSONB NOT NULL DEFAULT '{}'::jsonb,
            "count" INTEGER NOT NULL DEFAULT 0::int4
        );
        CREATE INDEX IF NOT EXISTS "items_active_idx" ON "items" USING btree ("owner_id") WHERE "count" > 0;
        CREATE INDEX "items_expr_idx" ON "items" (LOWER("day"));
    "#;
    let translated = translate_ddl_to_mysql(ddl);
    assert_eq!(
        translated.len(),
        2,
        "functional index must be dropped: {translated:?}"
    );
    let create = &translated[0];
    assert!(create.contains("CHAR(36)"));
    assert!(create.contains("DEFAULT (UUID())"));
    assert!(create.contains("TIMESTAMP"));
    assert!(create.contains("DEFAULT (CURRENT_DATE)"));
    assert!(create.contains("DEFAULT ('{}')"));
    assert!(create.contains("DEFAULT 0"));
    assert!(!create.contains("::int4"));
    assert!(!create.contains("::jsonb"));
    assert!(
        create.contains(r#"FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE"#)
    );
    let index = &translated[1];
    assert!(!index.contains("IF NOT EXISTS"));
    assert!(!index.contains("USING btree"));
    assert!(!index.contains("WHERE"));

    // Read-only MySQL inspection statement classifier.
    for allowed in [
        "SELECT 1",
        "WITH cte AS (SELECT 1) SELECT * FROM cte",
        "EXPLAIN SELECT * FROM users",
        "DESCRIBE users",
        "DESC users",
        "SHOW TABLES",
        "SHOW DATABASES",
        "SHOW COLUMNS FROM users",
        "SHOW CREATE TABLE users",
        "SHOW VARIABLES LIKE 'sql_mode'",
        "SHOW STATUS LIKE 'Threads_connected'",
    ] {
        assert!(
            is_read_only_mysql_statement(allowed),
            "expected read-only statement to be allowed: {allowed}"
        );
    }
    for denied in [
        "INSERT INTO users VALUES (1)",
        "UPDATE users SET name = 'x'",
        "DELETE FROM users",
        "DROP TABLE users",
        "EXPLAIN ANALYZE SELECT 1",
        "SELECT * FROM users FOR UPDATE",
        "SELECT 1; SELECT 2",
        "/*!50000 DELETE FROM users */ SELECT 1",
    ] {
        assert!(
            !is_read_only_mysql_statement(denied),
            "expected statement to be denied: {denied}"
        );
    }

    // ConfiguredMysqlPool missing config fails fast and lifecycle does not open eagerly.
    struct EmptyConfig;
    impl ConfigProvider for EmptyConfig {
        fn get(&self, _: &str) -> Option<SecretValue> {
            None
        }
        fn get_all(&self) -> Values {
            Values::new()
        }
    }
    let configured = Arc::new(ConfiguredMysqlPool::new(
        Arc::new(EmptyConfig),
        FailureReporter::default(),
    ));
    assert!(!configured.is_open().await);
    assert_eq!(
        configured.pool().await.err().unwrap().kind(),
        ErrorKind::Connection
    );
    let registry = Registry::default();
    let lifecycle_provider = Arc::new(Lifecycle::default());
    registry.bond(PROCESS_LIFECYCLE, lifecycle_provider);
    let client = LifecycleClient::new(&registry);
    let unregister = configured.register_lifecycle(&client);
    assert!(!configured.is_open().await);
    configured.close().await;
    unregister();
}
