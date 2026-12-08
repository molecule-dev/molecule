use std::error::Error;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, with_transaction,
};
use molecule_api_sqlx::{Failure, FailureReporter, Operation, Postgres, Sqlite};
use url::Url;
use uuid::Uuid;

struct Scratch(PathBuf);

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
async fn postgres_bindings_metadata_errors_and_rollback() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL database URL");
    let url_parts =
        Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL test URL is invalid"));
    assert!(
        url_parts.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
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
        .query(&format!("SELECT * FROM {table} ORDER BY id"), &[])
        .await
        .unwrap();
    assert_eq!(result.fields[2].name, "temporary");
    transaction.rollback().await.unwrap();
    let after_rollback = database
        .query(&format!("SELECT * FROM {table} ORDER BY id"), &[])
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

#[cfg(feature = "mysql")]
#[test]
fn mysql_migration_preflight_reports_only_unsupported_real_constraints() {
    use molecule_api::database::{migration::MigrationPlan, sql_compatibility::SqlFeature};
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
