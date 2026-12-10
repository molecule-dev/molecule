use std::{
    fs,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::Arc,
};

use async_trait::async_trait;
use molecule_api::project_archive::{CaptureInput, Error, ExternalRestore, ExternalStateProvider};
use molecule_api_project_archive_external_state_duckdb::{DatabasePaths, DuckdbState, KIND};
use serde_json::{Value, json};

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
    assert_eq!(main.mode, Some(0o600));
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

#[cfg(unix)]
#[tokio::test]
async fn duckdb_archive_requires_regular_database_and_artifact_files() {
    use std::os::unix::fs::symlink;

    let root = tempfile::tempdir().unwrap();
    let database = root.path().join("rust-app.duckdb");
    let saved_file = root.path().join("rust-saved.duckdb");
    let alias = root.path().join("rust-symlink.duckdb");
    fs::write(&database, b"DUCK-MAIN").unwrap();
    symlink(&database, &alias).unwrap();
    let aliased = provider(vec![alias.clone()], 128);
    assert_eq!(
        aliased.capture(capture_input(root.path())).await.err(),
        Some(Error::UnsafePath)
    );
    let provider = provider(vec![database.clone()], 128);
    let snapshot = provider.capture(capture_input(root.path())).await.unwrap();
    fs::rename(&database, &saved_file).unwrap();
    fs::remove_file(&alias).unwrap();
    symlink(&saved_file, &alias).unwrap();
    assert_eq!(
        provider
            .restore(ExternalRestore {
                project_id: "rust-duckdb",
                records: &snapshot.records,
                part_path: &|_| Ok(alias.clone()),
            })
            .await,
        Err(Error::UnsafePath)
    );
    assert!(!database.exists());
}

#[tokio::test]
#[ignore = "requires the pinned DuckDB engine and published archive bond in an isolated npm directory"]
async fn duckdb_archive_reopens_with_the_real_pinned_engine() {
    use std::process::{Command, Stdio};

    let node = PathBuf::from(std::env::var_os("MOLECULE_TEST_DUCKDB_NODE").unwrap());
    let bindings = PathBuf::from(std::env::var_os("MOLECULE_TEST_DUCKDB_NODE_DIR").unwrap());
    assert!(node.is_absolute() && bindings.is_absolute());
    let root = tempfile::tempdir().unwrap();
    let database = root.path().join("rust-fixture.duckdb");
    let call = |action: &str, manifest: &Path| {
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
            .arg(manifest)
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
    let published = root.path().join("rust-published-archive/parts.json");
    let native = root.path().join("rust-native-archive/parts.json");
    call("seed", &published);
    call("capture-reference", &published);
    let provider = provider(vec![database.clone()], 16 * 1024 * 1024);
    let snapshot = provider.capture(capture_input(root.path())).await.unwrap();
    assert_eq!(snapshot.parts.len(), 1);
    let part = &snapshot.parts[0];
    let manifest = json!({
        "records": snapshot.records,
        "path": part.path,
        "kind": part.kind,
        "meta": part.meta,
    });
    let published_metadata: Value = serde_json::from_slice(&fs::read(&published).unwrap()).unwrap();
    assert_eq!(published_metadata, manifest);
    let published_bytes = published.with_file_name("rust-main-copy");
    assert_eq!(fs::read(&published_bytes).unwrap(), part.content);
    fs::rename(&database, root.path().join("rust-original.duckdb")).unwrap();
    provider
        .restore(ExternalRestore {
            project_id: "rust-duckdb",
            records: &serde_json::from_value::<Vec<_>>(published_metadata["records"].clone())
                .unwrap(),
            part_path: &|part| {
                assert_eq!(part, snapshot.parts[0].path);
                Ok(published_bytes.clone())
            },
        })
        .await
        .unwrap();
    call("verify", &published);
    fs::rename(&database, root.path().join("rust-native-restored.duckdb")).unwrap();
    fs::create_dir(native.parent().unwrap()).unwrap();
    fs::write(&native, serde_json::to_vec(&manifest).unwrap()).unwrap();
    fs::write(native.with_file_name("rust-main-copy"), &part.content).unwrap();
    call("restore-reference", &native);
    call("verify", &native);
}
