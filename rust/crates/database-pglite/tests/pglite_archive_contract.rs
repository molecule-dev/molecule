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

#[tokio::test]
async fn pglite_archive_handles_leading_slash_ts_tar_and_rejects_unsafe_or_corrupt_archives() {
    use std::collections::BTreeMap;
    use std::io::Write;

    use flate2::{Compression, write::GzEncoder};
    use molecule_api::project_archive::ExternalRecord;
    use molecule_api_database_pglite::archive::{
        DEFAULT_MAX_DATA_DIR_BYTES, DUMP_FORMAT, KIND, extract_archive, parse_data_dir,
    };
    use sha2::{Digest, Sha256};

    assert_eq!(DEFAULT_MAX_DATA_DIR_BYTES, 2 * 1024 * 1024 * 1024);

    // parse_data_dir handles memory://, normalizes /a/./b, and rejects schemes and traversal.
    assert_eq!(parse_data_dir("memory://").unwrap(), DataDir::Memory);
    assert_eq!(
        parse_data_dir("/tmp/./pglite/data").unwrap(),
        DataDir::Folder(PathBuf::from("/tmp/pglite/data"))
    );
    assert_eq!(parse_data_dir("idb://app"), Err(Error::UnsafePath));
    assert_eq!(parse_data_dir("relative/path"), Err(Error::UnsafePath));
    assert_eq!(parse_data_dir("/tmp/../escape"), Err(Error::UnsafePath));
    assert_eq!(parse_data_dir("   "), Err(Error::InvalidInput));

    // Build a TypeScript-style tar.gz where every entry has a leading '/' ("/PG_VERSION", "/base/1").
    let build_tar_gz = |entries: &[(&str, Option<&[u8]>)]| -> Vec<u8> {
        let mut tar_bytes = Vec::new();
        {
            let mut builder = tar::Builder::new(&mut tar_bytes);
            for (name, data) in entries {
                let mut header = tar::Header::new_gnu();
                if let Some(bytes) = data {
                    header.set_entry_type(tar::EntryType::Regular);
                    header.set_size(bytes.len() as u64);
                    header.set_mode(0o600);
                    header.set_cksum();
                    builder.append_data(&mut header, *name, *bytes).unwrap();
                } else {
                    header.set_entry_type(tar::EntryType::Directory);
                    header.set_size(0);
                    header.set_mode(0o700);
                    header.set_cksum();
                    builder
                        .append_data(&mut header, *name, std::io::empty())
                        .unwrap();
                }
            }
            builder.finish().unwrap();
        }
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&tar_bytes).unwrap();
        encoder.finish().unwrap()
    };

    // Note: tar::Builder rejects absolute paths by default in append_data, so craft raw GNU header path for leading '/'.
    let build_raw_leading_slash_tar_gz = |paths: &[(&str, &[u8])]| -> Vec<u8> {
        let mut tar_bytes = Vec::new();
        for (name, data) in paths {
            let mut block = [0u8; 512];
            block[0..name.len()].copy_from_slice(name.as_bytes());
            block[100..107].copy_from_slice(b"0000600");
            block[108..115].copy_from_slice(b"0000000");
            block[116..123].copy_from_slice(b"0000000");
            let size_oct = format!("{:011o}", data.len());
            block[124..135].copy_from_slice(size_oct.as_bytes());
            block[136..147].copy_from_slice(b"00000000000");
            block[148..156].fill(b' ');
            block[156] = b'0';
            block[257..263].copy_from_slice(b"ustar\0");
            block[263..265].copy_from_slice(b"00");
            let sum: u32 = block.iter().map(|b| u32::from(*b)).sum();
            let cksum = format!("{sum:06o}\0 ");
            block[148..156].copy_from_slice(cksum.as_bytes());
            tar_bytes.extend_from_slice(&block);
            tar_bytes.extend_from_slice(data);
            let rem = data.len() % 512;
            if rem != 0 {
                tar_bytes.extend(std::iter::repeat_n(0u8, 512 - rem));
            }
        }
        tar_bytes.extend(std::iter::repeat_n(0u8, 1024));
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&tar_bytes).unwrap();
        encoder.finish().unwrap()
    };

    let scratch = tempfile::tempdir().unwrap();
    let ts_archive =
        build_raw_leading_slash_tar_gz(&[("/PG_VERSION", b"17\n"), ("/base/1", b"ok")]);
    let ts_dest = scratch.path().join("ts-extracted");
    extract_archive(&ts_archive, &ts_dest, 64 * 1024).unwrap();
    assert_eq!(
        fs::read_to_string(ts_dest.join("PG_VERSION")).unwrap(),
        "17\n"
    );
    assert_eq!(fs::read_to_string(ts_dest.join("base/1")).unwrap(), "ok");

    // Multi-member gzip succeeds.
    let member_archive = build_tar_gz(&[("PG_VERSION", Some(b"17\n"))]);
    let mut multi = member_archive.clone();
    let empty_member = {
        let enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.finish().unwrap()
    };
    multi.extend_from_slice(&empty_member);
    let multi_dest = scratch.path().join("multi-extracted");
    extract_archive(&multi, &multi_dest, 64 * 1024).unwrap();
    assert_eq!(
        fs::read_to_string(multi_dest.join("PG_VERSION")).unwrap(),
        "17\n"
    );

    // Path traversal inside tar is rejected with UnsafePath.
    let traversal = build_raw_leading_slash_tar_gz(&[("../escape", b"bad")]);
    assert_eq!(
        extract_archive(&traversal, &scratch.path().join("trav"), 64 * 1024),
        Err(Error::UnsafePath)
    );

    // Duplicate normalized entries ("PG_VERSION" and "/PG_VERSION") are rejected.
    let dup = build_raw_leading_slash_tar_gz(&[("PG_VERSION", b"17\n"), ("/PG_VERSION", b"17\n")]);
    assert_eq!(
        extract_archive(&dup, &scratch.path().join("dup"), 64 * 1024),
        Err(Error::UnsafePath)
    );

    // Size limit enforcement on uncompressed tar.
    assert_eq!(
        extract_archive(&ts_archive, &scratch.path().join("tiny"), 100),
        Err(Error::SizeLimit)
    );

    // Missing PG_VERSION fails with InvalidArtifact.
    let no_marker = build_tar_gz(&[("base/1", Some(b"ok"))]);
    assert_eq!(
        extract_archive(&no_marker, &scratch.path().join("nomarker"), 64 * 1024),
        Err(Error::InvalidArtifact)
    );

    // Corrupt gzip fails with InvalidArtifact.
    assert_eq!(
        extract_archive(b"not-a-gzip", &scratch.path().join("corrupt"), 64 * 1024),
        Err(Error::InvalidArtifact)
    );

    // Restore record validation: duplicate declared normalized paths, memory record checks, sha256 mismatch, occupied target.
    let config = Config {
        node: PathBuf::from("/rust-fixture/node"),
        engine_directory: scratch.path().to_path_buf(),
        data_directory: None,
        acquire_timeout: Duration::from_secs(3),
    };
    let dup_provider = PgliteArchive::new(
        Arc::new(Paths(vec![
            DataDir::Folder(scratch.path().join("db")),
            DataDir::Folder(scratch.path().join(".").join("db")),
        ])),
        config.clone(),
        NonZeroUsize::new(64 * 1024).unwrap(),
    );
    assert_eq!(
        dup_provider
            .capture(CaptureInput {
                project_id: "rust-pglite-archive",
                work_dir: scratch.path(),
            })
            .await
            .err(),
        Some(Error::DuplicatePath)
    );

    let target = scratch.path().join("occupied-db");
    fs::create_dir(&target).unwrap();
    fs::write(target.join("PG_VERSION"), b"17\n").unwrap();
    let archive_file = scratch.path().join("part.tar.gz");
    fs::write(&archive_file, &ts_archive).unwrap();
    let target_str = target.to_str().unwrap().to_owned();
    const PART_ENCODE: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.');
    let encoded_part = format!(
        "database/pglite/{}.tar.gz",
        percent_encoding::utf8_percent_encode(&target_str, PART_ENCODE)
    );
    let provider = PgliteArchive::new(
        Arc::new(Paths(vec![
            DataDir::Folder(target.clone()),
            DataDir::Memory,
        ])),
        config,
        NonZeroUsize::new(64 * 1024).unwrap(),
    );
    let resolve = |_: &str| Ok(archive_file.clone());

    // Wrong sha256 rejected as InvalidArtifact.
    let bad_sha = ExternalRecord {
        kind: KIND.into(),
        id: target_str.clone(),
        part: Some(encoded_part.clone()),
        detail: Some(BTreeMap::from([
            ("format".into(), Detail::Text(DUMP_FORMAT.into())),
            (
                "bytes".into(),
                Detail::Number(serde_json::Number::from(ts_archive.len())),
            ),
            ("sha256".into(), Detail::Text("0".repeat(64))),
            ("tables".into(), Detail::Text("{}".into())),
        ])),
    };
    assert_eq!(
        provider
            .restore(ExternalRestore {
                project_id: "rust-pglite-archive",
                records: &[bad_sha],
                part_path: &resolve,
            })
            .await,
        Err(Error::InvalidArtifact)
    );

    // Valid sha256 on occupied directory is rejected with InvalidInput before unpacking.
    let digest = hex::encode(Sha256::digest(&ts_archive));
    let occupied_record = ExternalRecord {
        kind: KIND.into(),
        id: target_str,
        part: Some(encoded_part),
        detail: Some(BTreeMap::from([
            ("format".into(), Detail::Text(DUMP_FORMAT.into())),
            (
                "bytes".into(),
                Detail::Number(serde_json::Number::from(ts_archive.len())),
            ),
            ("sha256".into(), Detail::Text(digest)),
            ("tables".into(), Detail::Text("{}".into())),
        ])),
    };
    assert_eq!(
        provider
            .restore(ExternalRestore {
                project_id: "rust-pglite-archive",
                records: &[occupied_record],
                part_path: &resolve,
            })
            .await,
        Err(Error::InvalidInput)
    );

    // Memory record with part present fails InvalidArtifact; valid memory record succeeds.
    let bad_mem = ExternalRecord {
        kind: KIND.into(),
        id: MEMORY_DATA_DIR.into(),
        part: Some("database/pglite/mem.tar.gz".into()),
        detail: Some(BTreeMap::from([("durable".into(), Detail::Boolean(false))])),
    };
    assert_eq!(
        provider
            .restore(ExternalRestore {
                project_id: "rust-pglite-archive",
                records: &[bad_mem],
                part_path: &resolve,
            })
            .await,
        Err(Error::InvalidArtifact)
    );
    let ok_mem = ExternalRecord {
        kind: KIND.into(),
        id: MEMORY_DATA_DIR.into(),
        part: None,
        detail: Some(BTreeMap::from([("durable".into(), Detail::Boolean(false))])),
    };
    provider
        .restore(ExternalRestore {
            project_id: "rust-pglite-archive",
            records: &[ok_mem],
            part_path: &resolve,
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn pglite_archive_quiesces_live_pool_captures_without_closing_and_refuses_restore_over_open_instance()
 {
    use std::{
        collections::BTreeMap,
        future::Future,
        pin::Pin,
        sync::{
            Mutex as StdMutex,
            atomic::{AtomicUsize, Ordering},
        },
    };

    use molecule_api::database::{
        Connection, DatabaseError, DatabaseFuture, ErrorKind, Parameter, QueryResult, SqlDialect,
        Transaction,
    };
    use molecule_api_database_pglite::{
        InstanceRegistry,
        archive::{
            ArchiveVerifier, Counts, DUMP_FORMAT, KIND, QuiescedLiveInstance, canonical_lookup_key,
        },
    };

    struct StubLiveDb {
        checkpoints: AtomicUsize,
        closes: AtomicUsize,
        queries: StdMutex<Vec<String>>,
    }

    impl Database for StubLiveDb {
        fn sql_dialect(&self) -> SqlDialect {
            SqlDialect::Postgres
        }
        fn query<'a>(
            &'a self,
            text: &'a str,
            _parameters: &'a [Parameter<'a>],
        ) -> DatabaseFuture<'a, QueryResult> {
            let stmt = text.to_owned();
            Box::pin(async move {
                self.queries.lock().unwrap().push(stmt.clone());
                if stmt.contains("server_version") {
                    return Ok(QueryResult {
                        rows: vec![BTreeMap::from([("v".into(), Cell::Text("17.4".into()))])],
                        row_count: Some(1),
                        fields: Vec::new(),
                    });
                }
                if stmt.contains("pg_class") {
                    return Ok(QueryResult {
                        rows: vec![
                            BTreeMap::from([
                                ("schema".into(), Cell::Text("public".into())),
                                ("name".into(), Cell::Text("notes".into())),
                                ("kind".into(), Cell::Text("r".into())),
                            ]),
                            BTreeMap::from([
                                ("schema".into(), Cell::Text("public".into())),
                                ("name".into(), Cell::Text("notes_id_seq".into())),
                                ("kind".into(), Cell::Text("S".into())),
                            ]),
                        ],
                        row_count: Some(2),
                        fields: Vec::new(),
                    });
                }
                if stmt.contains("count(*)") {
                    return Ok(QueryResult {
                        rows: vec![BTreeMap::from([("n".into(), Cell::Text("3".into()))])],
                        row_count: Some(1),
                        fields: Vec::new(),
                    });
                }
                if stmt.contains("last_value") {
                    return Ok(QueryResult {
                        rows: vec![BTreeMap::from([("n".into(), Cell::Text("3".into()))])],
                        row_count: Some(1),
                        fields: Vec::new(),
                    });
                }
                if stmt.eq_ignore_ascii_case("CHECKPOINT") {
                    self.checkpoints.fetch_add(1, Ordering::SeqCst);
                    return Ok(QueryResult::default());
                }
                Err(DatabaseError::new(ErrorKind::Query, None, None))
            })
        }
        fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
            Box::pin(async { Err(DatabaseError::new(ErrorKind::Connection, None, None)) })
        }
        fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
            Box::pin(async { Err(DatabaseError::new(ErrorKind::Connection, None, None)) })
        }
        fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
            Box::pin(async {
                self.closes.fetch_add(1, Ordering::SeqCst);
            })
        }
    }

    struct StubVerifier {
        expected: Counts,
        verified_dirs: AtomicUsize,
    }

    #[async_trait]
    impl ArchiveVerifier for StubVerifier {
        async fn verify(&self, directory: PathBuf, counts: &Counts) -> Result<(), Error> {
            assert!(directory.join("PG_VERSION").is_file());
            assert_eq!(counts, &self.expected);
            self.verified_dirs.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    let scratch = tempfile::tempdir().unwrap();
    let data_dir = scratch.path().join("live-pglite");
    fs::create_dir_all(data_dir.join("base")).unwrap();
    fs::write(data_dir.join("PG_VERSION"), b"17\n").unwrap();
    fs::write(data_dir.join("base/16384"), b"page-bytes").unwrap();

    let canonical_key = canonical_lookup_key(&data_dir).unwrap();
    let db = Arc::new(StubLiveDb {
        checkpoints: AtomicUsize::new(0),
        closes: AtomicUsize::new(0),
        queries: StdMutex::new(Vec::new()),
    });
    let live_registry = Arc::new(InstanceRegistry::<QuiescedLiveInstance<StubLiveDb>>::new());

    // Register a live open instance representing the application's running PGlite pool.
    let app_lease = live_registry
        .acquire(Some(canonical_key.clone()), || async {
            Ok(QuiescedLiveInstance::new(
                Arc::clone(&db),
                data_dir.clone(),
                Duration::from_millis(200),
            ))
        })
        .await
        .unwrap();
    assert_eq!(live_registry.active_refs(&canonical_key), 1);

    let expected_counts = BTreeMap::from([
        ("\"public\".\"notes\"".into(), "3".into()),
        ("sequence \"public\".\"notes_id_seq\"".into(), "3".into()),
    ]);
    let verifier = Arc::new(StubVerifier {
        expected: expected_counts.clone(),
        verified_dirs: AtomicUsize::new(0),
    });
    let engine_cfg = Config {
        node: PathBuf::from("/rust-fixture/node"),
        engine_directory: scratch.path().to_path_buf(),
        data_directory: None,
        acquire_timeout: Duration::from_millis(200),
    };
    let archive = PgliteArchive::new(
        Arc::new(Paths(vec![
            DataDir::Folder(data_dir.clone()),
            DataDir::Memory,
        ])),
        engine_cfg,
        NonZeroUsize::new(1024 * 1024).unwrap(),
    )
    .with_coordinator(Arc::new(Arc::clone(&live_registry)))
    .with_verifier(verifier.clone());

    // 1. Holding an active operation beyond acquire_timeout causes dump_data_dir to time out cleanly.
    let stuck_op = app_lease.get().acquire_operation().await.unwrap();
    assert_eq!(
        app_lease.get().dump_data_dir(64 * 1024).await.unwrap_err(),
        Error::Unavailable
    );
    drop(stuck_op);

    // 2. Capture waits for an active transaction/operation to drain before checkpointing and dumping,
    //    and leaves the application's live pool open (refs == 1, closes == 0).
    let active_op = app_lease.get().acquire_operation().await.unwrap();
    let release_op = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(40)).await;
        drop(active_op);
    });
    let snapshot = archive
        .capture(CaptureInput {
            project_id: "rust-pglite-archive",
            work_dir: scratch.path(),
        })
        .await
        .unwrap();
    release_op.await.unwrap();

    assert_eq!(live_registry.active_refs(&canonical_key), 1);
    assert_eq!(db.closes.load(Ordering::SeqCst), 0);
    assert_eq!(db.checkpoints.load(Ordering::SeqCst), 1);
    assert_eq!(verifier.verified_dirs.load(Ordering::SeqCst), 1);
    assert_eq!(snapshot.parts.len(), 1);
    assert_eq!(snapshot.records.len(), 2);
    let folder_record = &snapshot.records[0];
    assert_eq!(folder_record.kind, KIND);
    let detail = folder_record.detail.as_ref().unwrap();
    assert!(matches!(
        detail.get("format"),
        Some(Detail::Text(fmt)) if fmt == DUMP_FORMAT
    ));
    assert!(matches!(
        detail.get("postgresVersion"),
        Some(Detail::Text(v)) if v == "17.4"
    ));
    let recorded_tables: Counts = match detail.get("tables").unwrap() {
        Detail::Text(raw) => serde_json::from_str(raw).unwrap(),
        _ => panic!("expected text tables detail"),
    };
    assert_eq!(recorded_tables, expected_counts);

    // 3. Restore refuses to touch a directory currently open in the live registry (JoinedInstanceError parity),
    //    even if the folder itself were empty!
    let part_file = scratch.path().join("captured.tar.gz");
    fs::write(&part_file, &snapshot.parts[0].content).unwrap();
    let resolve = |_: &str| Ok(part_file.clone());
    assert_eq!(
        archive
            .restore(ExternalRestore {
                project_id: "rust-pglite-archive",
                records: &snapshot.records,
                part_path: &resolve,
            })
            .await,
        Err(Error::InvalidInput)
    );
    // Live folder untouched.
    assert!(data_dir.join("base/16384").is_file());

    // 4. Once the application closes its live pool and the target folder is cleared, restore succeeds.
    assert!(
        app_lease
            .release(|inst| async move {
                inst.dump_data_dir(0).await.ok();
            })
            .await
            .is_some()
    );
    assert!(!live_registry.is_open(&canonical_key));
    fs::remove_dir_all(&data_dir).unwrap();
    archive
        .restore(ExternalRestore {
            project_id: "rust-pglite-archive",
            records: &snapshot.records,
            part_path: &resolve,
        })
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(data_dir.join("PG_VERSION")).unwrap(),
        "17\n"
    );
    assert_eq!(
        fs::read(data_dir.join("base/16384")).unwrap(),
        b"page-bytes"
    );
    assert_eq!(verifier.verified_dirs.load(Ordering::SeqCst), 2);
}
