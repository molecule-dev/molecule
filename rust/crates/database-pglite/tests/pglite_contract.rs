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
