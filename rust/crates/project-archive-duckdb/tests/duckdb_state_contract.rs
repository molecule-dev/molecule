use std::{
    fs,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::Arc,
};

use async_trait::async_trait;
use molecule_api::project_archive::{CaptureInput, Error, ExternalRestore, ExternalStateProvider};
use molecule_api_project_archive_external_state_duckdb::{DatabasePaths, DuckdbState, KIND};

struct Paths(Vec<PathBuf>);

#[async_trait]
impl DatabasePaths for Paths {
    async fn paths(&self, project: &str) -> Result<Vec<PathBuf>, Error> {
        assert_eq!(project, "rust-duckdb");
        Ok(self.0.clone())
    }
}

fn provider(paths: Vec<PathBuf>, max: usize) -> DuckdbState {
    DuckdbState::new(Arc::new(Paths(paths)), NonZeroUsize::new(max).unwrap())
}

fn capture_input(dir: &Path) -> CaptureInput<'_> {
    CaptureInput {
        project_id: "rust-duckdb",
        work_dir: dir,
    }
}

#[tokio::test]
async fn duckdb_copies_main_and_wal_and_restores_to_declared_paths() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("rust-restored");
    fs::create_dir(&dir).unwrap();
    let database = dir.join("rust-app ('local').duckdb");
    let wal = dir.join("rust-app ('local').duckdb.wal");
    fs::write(&database, b"DUCK-MAIN").unwrap();
    fs::write(&wal, b"DUCK-WAL").unwrap();
    let provider = provider(vec![database.clone()], 128);
    assert_eq!(provider.kind(), KIND);
    let capture = provider.capture(capture_input(root.path())).await.unwrap();
    let [main, log] = capture.parts.as_slice() else {
        panic!("expected a database and its WAL");
    };
    assert!(main.path.starts_with("database/duckdb/%2F"));
    assert!(main.path.ends_with("rust-app%20('local').duckdb"));
    assert_eq!(main.content, b"DUCK-MAIN");
    assert_eq!(log.content, b"DUCK-WAL");
    assert_eq!(main.kind.as_deref(), Some("database"));
    assert_eq!(main.meta.as_ref().unwrap()["engine"], "duckdb");
    assert_eq!(
        main.meta.as_ref().unwrap()["source"],
        database.to_str().unwrap()
    );
    assert_eq!(capture.records[1].id, wal.to_str().unwrap());
    let saved_main = root.path().join("rust-main-copy");
    let saved_log = root.path().join("rust-log-copy");
    fs::rename(&database, &saved_main).unwrap();
    fs::rename(&wal, &saved_log).unwrap();
    fs::remove_dir(&dir).unwrap();
    let locate = |part: &str| match part {
        path if path == main.path => Ok(saved_main.clone()),
        path if path == log.path => Ok(saved_log.clone()),
        _ => Err(Error::MissingPart),
    };
    let restore = || ExternalRestore {
        project_id: "rust-duckdb",
        records: &capture.records,
        part_path: &locate,
    };
    provider.restore(restore()).await.unwrap();
    assert_eq!(fs::read(&database).unwrap(), b"DUCK-MAIN");
    assert_eq!(fs::read(&wal).unwrap(), b"DUCK-WAL");
    assert_eq!(provider.restore(restore()).await, Err(Error::InvalidInput));
}

#[tokio::test]
async fn duckdb_fails_closed_on_missing_databases_untrusted_records_and_size_limits() {
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("rust-checkpointed.duckdb");
    let missing = root.path().join("rust-absent.duckdb");
    let empty = provider(vec![], 128)
        .capture(capture_input(root.path()))
        .await
        .unwrap();
    assert!(empty.parts.is_empty() && empty.records.is_empty());

    fs::write(&db, b"DATABASE").unwrap();
    for (result, expected) in [
        (
            provider(vec![db.clone(), missing.clone()], 128)
                .capture(capture_input(root.path()))
                .await,
            Error::Unavailable,
        ),
        (
            provider(vec![db.clone(), db.clone()], 128)
                .capture(capture_input(root.path()))
                .await,
            Error::DuplicatePath,
        ),
        (
            provider(vec![db.clone()], 1)
                .capture(capture_input(root.path()))
                .await,
            Error::SizeLimit,
        ),
    ] {
        assert_eq!(result.err(), Some(expected));
    }
    let provider = provider(vec![db.clone()], 128);
    let capture = provider.capture(capture_input(root.path())).await.unwrap();
    assert_eq!(capture.parts.len(), 1);
    for (id, part, expected) in [
        (
            missing.to_str().unwrap(),
            capture.records[0].part.clone(),
            Error::InvalidInput,
        ),
        (db.to_str().unwrap(), None, Error::MissingPart),
        (
            db.to_str().unwrap(),
            Some("foreign-part".into()),
            Error::InvalidArtifact,
        ),
    ] {
        let mut records = capture.records.clone();
        records[0].id = id.into();
        records[0].part = part;
        assert_eq!(
            provider
                .restore(ExternalRestore {
                    project_id: "rust-duckdb",
                    records: &records,
                    part_path: &|_| panic!(
                        "invalid records must be rejected before resolving a part"
                    ),
                })
                .await,
            Err(expected),
        );
    }
    assert_eq!(fs::read(&db).unwrap(), b"DATABASE");
}

#[tokio::test]
#[ignore = "requires Node and pinned @duckdb/node-api in an isolated npm directory"]
async fn duckdb_archive_reopens_with_the_real_pinned_engine() {
    use std::process::{Command, Stdio};

    let node = PathBuf::from(std::env::var_os("MOLECULE_TEST_DUCKDB_NODE").unwrap());
    let bindings = PathBuf::from(std::env::var_os("MOLECULE_TEST_DUCKDB_NODE_DIR").unwrap());
    assert!(node.is_absolute() && bindings.is_absolute());
    let root = tempfile::tempdir().unwrap();
    let database = root.path().join("rust-fixture.duckdb");
    let call = |action: &str| {
        let output = Command::new(&node)
            .env_clear()
            .current_dir(&bindings)
            .args([
                "--input-type=module",
                "--eval",
                include_str!("duckdb-fixture.mjs"),
                action,
            ])
            .arg(&database)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("could not run the pinned DuckDB engine");
        assert!(
            output.success(),
            "DuckDB fixture operation failed: {action}"
        );
    };
    call("seed");
    let provider = provider(vec![database.clone()], 16 * 1024 * 1024);
    let snapshot = provider.capture(capture_input(root.path())).await.unwrap();
    assert_eq!(snapshot.parts.len(), 1);
    let saved = root.path().join("rust-checkpoint-copy");
    fs::rename(&database, &saved).unwrap();
    provider
        .restore(ExternalRestore {
            project_id: "rust-duckdb",
            records: &snapshot.records,
            part_path: &|part| {
                assert_eq!(part, snapshot.parts[0].path);
                Ok(saved.clone())
            },
        })
        .await
        .unwrap();
    call("verify");
}
