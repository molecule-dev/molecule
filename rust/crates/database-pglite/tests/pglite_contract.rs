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

#[tokio::test]
async fn pglite_declares_capabilities_secrets_data_dir_resolution_and_reports_open_failures() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use molecule_api::{
        database::{
            migration::Migrator,
            sql_compatibility::{SqlFeature, SqlSupport},
        },
        secrets::Definitions,
    };
    use molecule_api_database_pglite::{DEFAULT_NODE_DATA_DIR, MEMORY_DATA_DIR, choose_data_dir};
    use molecule_api_sqlx::Operation;

    // Compile-time check that Pglite implements both Database and Migrator.
    fn assert_database_and_migrator<T: Database + Migrator>() {}
    assert_database_and_migrator::<Pglite>();

    // SQL capabilities declare all 3 features as Native.
    let caps = Pglite::sql_capabilities();
    for feature in [
        SqlFeature::FkReferentialAction,
        SqlFeature::PartialIndex,
        SqlFeature::UniquePartialIndex,
    ] {
        assert_eq!(caps[&feature].support, SqlSupport::Native);
    }

    // Secret registration matches TS secrets.ts.
    let definitions = Definitions::default();
    Pglite::register_secrets(&definitions);
    let def = definitions.get("PGLITE_DATA_DIR").unwrap();
    assert!(!def.required);
    assert_eq!(def.example.as_deref(), Some(DEFAULT_NODE_DATA_DIR));
    assert_eq!(
        def.default.as_ref().map(|v| v.expose()),
        Some(DEFAULT_NODE_DATA_DIR)
    );

    // choose_data_dir resolution order.
    assert_eq!(
        choose_data_dir(Some(MEMORY_DATA_DIR), Some("/env")),
        MEMORY_DATA_DIR
    );
    assert_eq!(
        choose_data_dir(Some("   "), Some("/env/dir")),
        DEFAULT_NODE_DATA_DIR
    );
    assert_eq!(choose_data_dir(None, Some("/env/dir")), "/env/dir");
    assert_eq!(choose_data_dir(None, Some("   ")), DEFAULT_NODE_DATA_DIR);
    assert_eq!(choose_data_dir(None, None), DEFAULT_NODE_DATA_DIR);

    // Zero timeout and relative data_directory rejected before spawning.
    let scratch = tempfile::tempdir().unwrap();
    let zero_timeout = Pglite::open(
        Config {
            node: PathBuf::from("/nonexistent-node"),
            engine_directory: scratch.path().to_path_buf(),
            data_directory: None,
            acquire_timeout: Duration::ZERO,
        },
        FailureReporter::default(),
    )
    .await;
    assert_eq!(
        zero_timeout.err().unwrap().kind(),
        ErrorKind::InvalidParameters
    );

    let rel_data = Pglite::open(
        Config {
            node: PathBuf::from("/nonexistent-node"),
            engine_directory: scratch.path().to_path_buf(),
            data_directory: Some(PathBuf::from("relative/data")),
            acquire_timeout: Duration::from_secs(1),
        },
        FailureReporter::default(),
    )
    .await;
    assert_eq!(rel_data.err().unwrap().kind(), ErrorKind::InvalidParameters);

    // Spawn failure on missing binary invokes FailureReporter with Operation::Open
    // AND creates missing parent directory for nested persistent data_directory cleanly.
    let reported = Arc::new(AtomicUsize::new(0));
    let reported_cb = reported.clone();
    let reporter = FailureReporter::new(move |failure| {
        assert_eq!(failure.operation, Operation::Open);
        reported_cb.fetch_add(1, Ordering::Relaxed);
    });
    let nested_dir = scratch.path().join("deep/nested/pglite-data");
    let failed = Pglite::open(
        Config {
            node: PathBuf::from("/nonexistent/molecule-node-bin"),
            engine_directory: scratch.path().to_path_buf(),
            data_directory: Some(nested_dir.clone()),
            acquire_timeout: Duration::from_secs(1),
        },
        reporter,
    )
    .await;
    assert_eq!(failed.err().unwrap().kind(), ErrorKind::Connection);
    assert_eq!(reported.load(Ordering::Relaxed), 1);
    assert!(nested_dir.parent().unwrap().is_dir());
}
