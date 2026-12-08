#![cfg(unix)]

use std::{
    fs,
    num::NonZeroUsize,
    path::PathBuf,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::{
    database::{Cell, Database},
    project_archive::{CaptureInput, Detail, Error, ExternalRestore, ExternalStateProvider},
};
use molecule_api_database_pglite::{
    Config, Pglite,
    archive::{DataDir, DataDirectories, MEMORY_DATA_DIR, PgliteArchive},
};
use molecule_api_sqlx::FailureReporter;

struct Paths(Vec<DataDir>);

#[async_trait]
impl DataDirectories for Paths {
    async fn directories(&self, project: &str) -> Result<Vec<DataDir>, Error> {
        assert_eq!(project, "rust-pglite-archive");
        Ok(self.0.clone())
    }
}

#[tokio::test]
async fn pglite_archive_records_volatile_state_and_refuses_missing_folders() {
    let scratch = tempfile::tempdir().unwrap();
    let config = Config {
        node: PathBuf::from("/rust-fixture/node"),
        engine_directory: scratch.path().to_path_buf(),
        data_directory: None,
        acquire_timeout: Duration::from_secs(3),
    };
    let input = || CaptureInput {
        project_id: "rust-pglite-archive",
        work_dir: scratch.path(),
    };
    let provider = |paths| {
        PgliteArchive::new(
            Arc::new(Paths(paths)),
            config.clone(),
            NonZeroUsize::new(16_384).unwrap(),
        )
    };
    let snapshot = provider(vec![DataDir::Memory])
        .capture(input())
        .await
        .unwrap();
    assert!(snapshot.parts.is_empty());
    assert_eq!(snapshot.records[0].id, MEMORY_DATA_DIR);
    let detail = snapshot.records[0].detail.as_ref().unwrap();
    assert!(matches!(
        detail.get("durable"),
        Some(Detail::Boolean(false))
    ));
    assert_eq!(
        provider(vec![DataDir::Folder(scratch.path().join("rust-missing"))])
            .capture(input())
            .await
            .err(),
        Some(Error::InvalidArtifact),
    );
}

#[tokio::test]
#[ignore = "requires pinned PGlite and PGlite socket modules"]
async fn pglite_archive_roundtrips_native_rows_and_sequences_with_the_original_engine() {
    let scratch = tempfile::tempdir().unwrap();
    let data = scratch.path().join("rust-pglite-archived");
    let config = Config {
        node: PathBuf::from(std::env::var_os("MOLECULE_TEST_PGLITE_NODE").unwrap()),
        engine_directory: PathBuf::from(std::env::var_os("MOLECULE_TEST_PGLITE_ENGINE").unwrap()),
        data_directory: Some(data.clone()),
        acquire_timeout: Duration::from_secs(5),
    };
    let db = Pglite::open(config.clone(), FailureReporter::default())
        .await
        .unwrap();
    db.query(
        "CREATE TABLE rust_archive_items (id BIGSERIAL PRIMARY KEY, label TEXT)",
        &[],
    )
    .await
    .unwrap();
    db.query(
        "INSERT INTO rust_archive_items(label) VALUES ('rust-pglite-item')",
        &[],
    )
    .await
    .unwrap();
    db.close().await;

    let archive = PgliteArchive::new(
        Arc::new(Paths(vec![DataDir::Folder(data.clone()), DataDir::Memory])),
        config.clone(),
        NonZeroUsize::new(128 * 1024 * 1024).unwrap(),
    );
    let snapshot = archive
        .capture(CaptureInput {
            project_id: "rust-pglite-archive",
            work_dir: scratch.path(),
        })
        .await
        .unwrap();
    assert_eq!(snapshot.parts.len(), 1);
    assert_eq!(snapshot.records.len(), 2);
    let part = &snapshot.parts[0];
    let archived = scratch.path().join("rust-pglite-roundtrip.tar.gz");
    fs::write(&archived, &part.content).unwrap();
    let independent = Command::new(&config.node)
        .env_clear()
        .current_dir(&config.engine_directory)
        .args([
            "--input-type=module",
            "--eval",
            include_str!("archive-fixture.mjs"),
        ])
        .arg(&archived)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert!(independent.success());

    let resolve = |path: &str| {
        assert_eq!(path, part.path);
        Ok(archived.clone())
    };
    let restore = || ExternalRestore {
        project_id: "rust-pglite-archive",
        records: &snapshot.records,
        part_path: &resolve,
    };
    assert_eq!(archive.restore(restore()).await, Err(Error::InvalidInput));
    let original = scratch.path().join("rust-before-restore");
    fs::rename(&data, &original).unwrap();

    let mut bad = part.content.clone();
    bad[0] ^= 1;
    fs::write(&archived, &bad).unwrap();
    assert_eq!(
        archive.restore(restore()).await,
        Err(Error::InvalidArtifact)
    );
    assert!(!data.exists());
    fs::write(&archived, &part.content).unwrap();
    archive.restore(restore()).await.unwrap();
    let restored = Pglite::open(config, FailureReporter::default())
        .await
        .unwrap();
    let output = restored
        .query(
            "INSERT INTO rust_archive_items(label) VALUES ('rust-new') RETURNING id",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(output.rows[0]["id"], Cell::Integer(2));
    restored.close().await;
}
