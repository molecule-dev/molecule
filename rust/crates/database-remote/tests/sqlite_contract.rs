use std::time::{Duration, Instant};

use molecule_api_database_remote::{
    RemoteDbError, RunQueryOptions, SqliteRemote, SqliteRoots, SqliteValue, TableType,
};
use serde_json::json;

#[tokio::test]
async fn scoped_sqlite_file_inspects_tables_and_reopens_in_readonly_mode() {
    let root = tempfile::Builder::new()
        .prefix("rust-remote-")
        .tempdir()
        .unwrap();
    let path = root.path().join("rust-inspect.sqlite");
    assert!(matches!(
        SqliteRemote::connect(&path, false, &SqliteRoots::default()).await,
        Err(RemoteDbError::InvalidConfig)
    ));
    let roots = SqliteRoots::new([root.path()]).unwrap();
    let db = SqliteRemote::connect(&path, false, &roots).await.unwrap();
    let options = RunQueryOptions::default();
    for sql in [
        "CREATE TABLE accounts(id INTEGER PRIMARY KEY)",
        "CREATE TABLE archive(id INTEGER PRIMARY KEY, account INTEGER REFERENCES accounts(id), body TEXT NOT NULL DEFAULT '')",
        "CREATE UNIQUE INDEX body_idx ON archive(body)",
        "CREATE VIEW archive_view AS SELECT id, body FROM archive",
    ] {
        db.run_query(sql, vec![], options).await.unwrap();
    }
    let result = db
        .run_query(
            "INSERT INTO archive(id, body) VALUES (?1, ?2)",
            vec![SqliteValue::Integer(1), SqliteValue::Text("sample".into())],
            options,
        )
        .await
        .unwrap();
    assert_eq!(result.row_count, 1);
    assert_eq!(db.list_schemas().await.unwrap()[0].name, "main");
    let tables = db.list_tables(None).await.unwrap();
    assert_eq!(tables.len(), 3);
    assert_eq!(tables[2].kind, TableType::View);
    let schema = db.describe_table("main", "archive").await.unwrap();
    assert_eq!(schema.name, "archive");
    assert!(schema.columns[0].primary_key);
    assert!(!schema.columns[2].nullable);
    assert_eq!(schema.columns[2].default_value.as_deref(), Some("''"));
    assert_eq!(schema.indexes[0].columns, ["body"]);
    assert!(schema.indexes[0].unique);
    assert_eq!(schema.foreign_keys[0].referenced_table, "accounts");
    assert_eq!(schema.foreign_keys[0].referenced_columns, ["id"]);
    assert_eq!(
        db.describe_table("main", "missing")
            .await
            .unwrap_err()
            .code(),
        "table-not-found"
    );
    db.disconnect().await;
    db.disconnect().await;
    assert_eq!(
        db.list_tables(None).await.unwrap_err().code(),
        "not-connected"
    );
    let readonly = SqliteRemote::connect(&path, true, &roots).await.unwrap();
    assert!(readonly.readonly());
    assert_eq!(
        readonly
            .run_query(
                "INSERT INTO archive(id, body) VALUES (2, 'blocked')",
                vec![],
                options,
            )
            .await
            .unwrap_err()
            .code(),
        "readonly-violation"
    );
    let existing = readonly
        .run_query(
            "SELECT body FROM archive WHERE id = ?1",
            vec![SqliteValue::Integer(1)],
            options,
        )
        .await
        .unwrap();
    assert_eq!(existing.rows[0]["body"], "sample");
    assert_eq!(existing.columns[0].data_type.as_deref(), Some("TEXT"));
    assert!(
        serde_json::to_value(existing)
            .unwrap()
            .get("truncated")
            .is_none()
    );
}

#[tokio::test]
async fn scoped_sqlite_caps_rows_preserves_bound_types_and_cancels_expensive_queries() {
    let db = SqliteRemote::connect(":memory:", false, &SqliteRoots::default())
        .await
        .unwrap();
    let result = db
        .run_query(
            "SELECT ?1 AS payload, ?2 AS empty UNION ALL SELECT X'CAFE', NULL",
            vec![SqliteValue::Blob(vec![1, 2]), SqliteValue::Null],
            RunQueryOptions {
                max_rows: 1,
                ..RunQueryOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(result.row_count, 1);
    assert!(result.truncated);
    assert_eq!(
        result.rows[0]["payload"],
        json!({"type":"Buffer","data":[1,2]})
    );
    assert_eq!(result.rows[0]["empty"], json!(null));

    let timeout = RunQueryOptions {
        timeout_ms: 20,
        ..RunQueryOptions::default()
    };
    let start = Instant::now();
    let result = db
        .run_query(
            "WITH RECURSIVE counter(n) AS
             (SELECT 1 UNION ALL SELECT n + 1 FROM counter WHERE n < 100000000)
             SELECT sum(n) FROM counter",
            vec![],
            timeout,
        )
        .await;
    assert_eq!(result.unwrap_err().code(), "timeout");
    assert!(start.elapsed() < Duration::from_secs(2));
    let result = db
        .run_query("SELECT 1 AS healthy", vec![], RunQueryOptions::default())
        .await
        .unwrap();
    assert_eq!(result.rows[0]["healthy"], 1);
}
