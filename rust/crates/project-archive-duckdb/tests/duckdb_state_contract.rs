use std::{
    fs,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::Arc,
};

use async_trait::async_trait;
use molecule_api::project_archive::{CaptureInput, Error, ExternalRestore, ExternalStateProvider};
use molecule_api_project_archive_external_state_duckdb::{
    DatabasePaths, DuckdbState, KIND, PART_PREFIX, WAL_SUFFIX, part_name,
};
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

#[tokio::test]
async fn duckdb_captures_and_restores_multiple_databases_atomically_and_rejects_partial_failures() {
    assert_eq!(PART_PREFIX, "database/duckdb/");
    assert_eq!(WAL_SUFFIX, ".wal");
    assert_eq!(
        part_name("/var/lib/app/a b/db.duckdb"),
        "database/duckdb/%2Fvar%2Flib%2Fapp%2Fa%20b%2Fdb.duckdb"
    );

    let root = tempfile::tempdir().unwrap();
    let db1 = root.path().join("one.duckdb");
    let db1_wal = root.path().join("one.duckdb.wal");
    let db2 = root.path().join("sub").join("two.duckdb");
    fs::create_dir(db2.parent().unwrap()).unwrap();
    fs::write(&db1, b"MAIN-1").unwrap();
    fs::write(&db1_wal, b"WAL-1").unwrap();
    fs::write(&db2, b"MAIN-2").unwrap();

    // Relative and parent-traversal paths are rejected
    assert_eq!(
        provider(vec![PathBuf::from("relative.duckdb")], 1024)
            .capture(capture_input(root.path()))
            .await
            .err(),
        Some(Error::UnsafePath)
    );
    assert_eq!(
        provider(vec![root.path().join("../escape.duckdb")], 1024)
            .capture(capture_input(root.path()))
            .await
            .err(),
        Some(Error::UnsafePath)
    );

    let state = provider(vec![db1.clone(), db2.clone()], 1024);
    let captured = state.capture(capture_input(root.path())).await.unwrap();
    assert_eq!(captured.parts.len(), 3);
    assert_eq!(captured.records.len(), 3);

    // Move originals aside into archive part files
    let part_dir = root.path().join("parts");
    fs::create_dir(&part_dir).unwrap();
    let p0 = part_dir.join("p0");
    let p1 = part_dir.join("p1");
    let p2 = part_dir.join("p2");
    fs::rename(&db1, &p0).unwrap();
    fs::rename(&db1_wal, &p1).unwrap();
    fs::rename(&db2, &p2).unwrap();

    // Wrong record kind rejected before any file is written
    let mut bad_kind = captured.records.clone();
    bad_kind[0].kind = "sqlite".into();
    assert_eq!(
        state
            .restore(ExternalRestore {
                project_id: "rust-duckdb",
                records: &bad_kind,
                part_path: &|_| panic!("must not resolve parts for wrong kind"),
            })
            .await,
        Err(Error::InvalidInput)
    );

    // Atomic restore: if the 3rd part is missing, neither db1 nor db1_wal is persisted
    let missing_part = part_dir.join("absent");
    assert_eq!(
        state
            .restore(ExternalRestore {
                project_id: "rust-duckdb",
                records: &captured.records,
                part_path: &|part| {
                    if part == captured.parts[0].path {
                        Ok(p0.clone())
                    } else if part == captured.parts[1].path {
                        Ok(p1.clone())
                    } else {
                        Ok(missing_part.clone())
                    }
                },
            })
            .await,
        Err(Error::Unavailable)
    );
    assert!(!db1.exists());
    assert!(!db1_wal.exists());
    assert!(!db2.exists());

    // Valid restore succeeds and restores all 3 files byte-for-byte
    state
        .restore(ExternalRestore {
            project_id: "rust-duckdb",
            records: &captured.records,
            part_path: &|part| {
                if part == captured.parts[0].path {
                    Ok(p0.clone())
                } else if part == captured.parts[1].path {
                    Ok(p1.clone())
                } else {
                    Ok(p2.clone())
                }
            },
        })
        .await
        .unwrap();
    assert_eq!(fs::read(&db1).unwrap(), b"MAIN-1");
    assert_eq!(fs::read(&db1_wal).unwrap(), b"WAL-1");
    assert_eq!(fs::read(&db2).unwrap(), b"MAIN-2");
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
