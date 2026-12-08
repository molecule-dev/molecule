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
