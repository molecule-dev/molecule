use std::process::Command;

use molecule_api_database_remote::{
    PostgresParameter, PostgresRemote, RemoteDbError, RunQueryOptions,
};
use molecule_api_sqlx::{FailureReporter, Postgres};
use serde_json::{Value, json};

async fn open(readonly: bool) -> PostgresRemote {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("isolated PostgreSQL test URL");
    let pool = Postgres::open(&url, FailureReporter::default())
        .await
        .expect("test database opens");
    PostgresRemote::from_pool(pool, readonly)
}

async fn prepare(db: &PostgresRemote, statements: &[&str]) {
    for statement in statements {
        db.run_query(statement, &[], RunQueryOptions::default())
            .await
            .unwrap();
    }
}

fn reported_query(result: molecule_api_database_remote::QueryResult) -> Value {
    let mut value = serde_json::to_value(result).unwrap();
    value.as_object_mut().unwrap().remove("executionTimeMs");
    value
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the pinned published Node provider"]
async fn postgres_remote_matches_published_read_queries_and_catalog() {
    let setup = open(false).await;
    prepare(&setup, &[
        "DROP SCHEMA IF EXISTS rust_inspect_published CASCADE",
        "CREATE SCHEMA rust_inspect_published",
        "CREATE TABLE rust_inspect_published.parent (id integer PRIMARY KEY)",
        "CREATE TABLE rust_inspect_published.archive (
            id integer PRIMARY KEY, account integer REFERENCES rust_inspect_published.parent(id),
            title varchar(12) NOT NULL DEFAULT 'rust-title'
        )",
        "CREATE UNIQUE INDEX archive_title ON rust_inspect_published.archive (title)",
        "CREATE VIEW rust_inspect_published.summary AS SELECT id FROM rust_inspect_published.archive",
    ]).await;
    let db = open(true).await;
    let query = db
        .run_query(
        "SELECT n::int4 AS n, n::bigint + 9007199254740992 AS large,
                n::numeric / 10 AS decimal, $1::text AS label, decode('ff00', 'hex') AS bytes,
                0.000::numeric AS zero, -123456789012345678901234567890.0000123400::numeric AS precise,
                'NaN'::numeric AS nan, 'Infinity'::numeric AS infinity, '-Infinity'::numeric AS negative_infinity
         FROM generate_series(1, 3) n",
            &[PostgresParameter::Text("rust-typed")],
            RunQueryOptions {
                max_rows: 2,
                ..RunQueryOptions::default()
            },
        )
        .await
        .unwrap();
    let empty = db
        .run_query(
            "SELECT 1::int AS n WHERE FALSE",
            &[],
            RunQueryOptions::default(),
        )
        .await
        .unwrap();
    let tables = db
        .list_tables(Some("rust_inspect_published"))
        .await
        .unwrap();
    let table = db
        .describe_table("rust_inspect_published", "archive")
        .await
        .unwrap();
    let schemas: Vec<_> = db
        .list_schemas()
        .await
        .unwrap()
        .into_iter()
        .filter(|schema| schema.name == "rust_inspect_published")
        .collect();
    let output = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/postgres_reference.mjs"
        ))
        .output()
        .expect("Node PostgreSQL reference launches");
    assert!(
        output.status.success(),
        "published PostgreSQL contract failed"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    prepare(&setup, &["DROP SCHEMA rust_inspect_published CASCADE"]).await;
    setup.disconnect().await;
    db.disconnect().await;
    assert_eq!(
        reference,
        json!({"query":reported_query(query), "empty":reported_query(empty), "tables":tables, "table":table, "schemas":schemas})
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn postgres_remote_enforces_access_limits_and_disconnects() {
    let setup = open(false).await;
    prepare(
        &setup,
        &[
            "DROP SCHEMA IF EXISTS rust_inspect_access CASCADE",
            "CREATE SCHEMA rust_inspect_access",
            "CREATE TABLE rust_inspect_access.parent (a integer, b integer, PRIMARY KEY (a,b))",
            "CREATE TABLE rust_inspect_access.child (c integer, d integer,
            FOREIGN KEY (d,c) REFERENCES rust_inspect_access.parent (a,b))",
            "INSERT INTO rust_inspect_access.parent VALUES (1,2)",
        ],
    )
    .await;
    let db = open(true).await;
    assert!(db.readonly());
    let options = RunQueryOptions::default();
    assert_eq!(db.run_query("WITH updated AS (UPDATE rust_inspect_access.parent SET a=7 RETURNING a) SELECT * FROM updated", &[], options).await, Err(RemoteDbError::ReadonlyViolation));
    assert_eq!(
        db.run_query("SELECT 1; SELECT 2", &[], options).await,
        Err(RemoteDbError::QueryFailed)
    );
    assert_eq!(
        db.run_query(
            "SELECT pg_sleep(2)",
            &[],
            RunQueryOptions {
                timeout_ms: 70,
                ..options
            }
        )
        .await,
        Err(RemoteDbError::Timeout)
    );
    let result = db
        .run_query(
            "SELECT a FROM rust_inspect_access.parent",
            &[],
            RunQueryOptions {
                max_rows: 0,
                ..options
            },
        )
        .await
        .unwrap();
    assert_eq!(result.row_count, 1);
    assert!(result.rows.is_empty());
    assert!(result.truncated);
    assert_eq!(result.columns[0].data_type.as_deref(), Some("23"));
    let child = db
        .describe_table("rust_inspect_access", "child")
        .await
        .unwrap();
    assert_eq!(child.foreign_keys[0].columns, ["d", "c"]);
    assert_eq!(child.foreign_keys[0].referenced_columns, ["a", "b"]);
    assert!(matches!(
        db.describe_table("rust_inspect_access", "missing").await,
        Err(RemoteDbError::TableNotFound)
    ));
    let clone = db.clone();
    db.disconnect().await;
    assert_eq!(clone.list_schemas().await, Err(RemoteDbError::NotConnected));
    prepare(&setup, &["DROP SCHEMA rust_inspect_access CASCADE"]).await;
    setup.disconnect().await;
}
