use std::{
    io::{Cursor, Read, Write},
    num::{NonZeroU64, NonZeroUsize},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use async_trait::async_trait;
use aws_sdk_s3::config::Credentials;
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use molecule_api::{
    bond::Registry,
    project_archive::{
        ArchiveInput, ArchiveProvider, Error, Metadata, PROJECT_ARCHIVE, Part, RestoreInput,
        provider,
    },
    uploads::{FileStream, UPLOADS, Upload, UploadError, UploadProvider, UploadedFile},
};
use molecule_api_project_archive_object_storage::{ObjectStorage, Options};
use molecule_api_s3::{Connection, Uploads};
use molecule_api_uploads_filesystem::Filesystem;
use serde_json::Value;
use tar::{Archive, Builder, EntryType, Header};
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

#[tokio::test]
async fn archive_storage_reads_back_and_restores_a_versioned_artifact() {
    let root = TestRoot::new();
    let uploads = Filesystem::open(&root.0, NonZeroU64::new(65536).unwrap())
        .await
        .unwrap();
    let bonds = Registry::default();
    bonds.bond(UPLOADS, Arc::new(uploads.clone()));
    let storage = Arc::new(ObjectStorage::from_bonds(&bonds, options()).unwrap());
    bonds.bond(PROJECT_ARCHIVE, storage);
    let provider = provider(&bonds).unwrap();
    let new = input(vec![
        part("database/rust-dump.sql", b"Rust database dump", None),
        part("source/rust-ü.txt", b"Rust article", Some(0o4755)),
    ]);
    let result = provider.archive(new).await.unwrap();
    assert!(result.verified() && result.verification.is_complete());
    assert_eq!(result.manifest.format_version, 3);
    assert_eq!(result.manifest.parts.count, 2);
    assert_eq!(result.manifest.parts.sha256.len(), 64);
    assert_eq!(serde_json::to_value(&result).unwrap()["verified"], true);
    assert_eq!(
        serde_json::to_value(&result).unwrap()["orphanCleanup"]["attempted"],
        false
    );
    let status = provider.status(&result.storage_id).await.unwrap().unwrap();
    assert_eq!(status.project_id, "rust-owned-project");
    assert_eq!(status.manifest.parts.sha256, result.manifest.parts.sha256);
    assert_eq!(status.bytes, result.bytes);
    let restored = provider.restore(restore(&result.storage_id)).await.unwrap();
    assert_eq!(restored.project_id, "rust-restored-project");
    assert_eq!(restored.manifest.project_id, status.project_id);
    assert_eq!(restored.parts[0].content, b"Rust database dump");
    assert_eq!(restored.parts[1].path, "source/rust-ü.txt");
    assert_eq!(restored.parts[1].content, b"Rust article");
    assert_eq!(restored.parts[1].mode, Some(0o755));
    assert_eq!(
        restored.parts[1].meta.as_ref().unwrap()["origin"],
        "rust-contract"
    );

    let second = provider
        .archive(input(vec![part(
            "source/rust.txt",
            b"another version",
            None,
        )]))
        .await
        .unwrap();
    assert_ne!(second.storage_id, result.storage_id);
    provider.remove(&result.storage_id).await.unwrap();
    assert!(provider.status(&result.storage_id).await.unwrap().is_none());
    assert!(provider.status(&second.storage_id).await.unwrap().is_some());
}

#[tokio::test]
async fn archive_storage_restores_an_artifact_written_by_the_typescript_provider() {
    let root = TestRoot::new();
    let uploads = Filesystem::open(&root.0, NonZeroU64::new(65536).unwrap())
        .await
        .unwrap();
    // Written and verified by the TypeScript object-storage provider at e406c44e6de7.
    let archive = include_bytes!("fixtures/rust-typescript-v3.tar.gz");
    let id = uploads
        .upload(Upload {
            stream: Box::pin(Cursor::new(archive)),
            fieldname: "archive".into(),
            filename: Some("rust-typescript-v3.tar.gz".into()),
            encoding: "binary".into(),
            mime_type: "application/gzip".into(),
            allow_active_types: false,
            cancel: CancellationToken::new(),
        })
        .await
        .unwrap()
        .id;
    let provider = ObjectStorage::new(Arc::new(uploads), options()).unwrap();
    let saved = provider.status(&id).await.unwrap().unwrap();
    assert_eq!(
        saved.manifest.parts.sha256,
        "098b3810ce9b04dbbf1a9552ea5b44b2d168b761757081448b85269e6dde1678"
    );
    let restored = provider.restore(restore(&id)).await.unwrap();
    assert_eq!(
        restored.manifest.project_id,
        "rust-typescript-fixture-project"
    );
    assert_eq!(
        restored.manifest.metadata.as_ref().unwrap()["revision"],
        "7"
    );
    assert_eq!(restored.parts[0].path, "database/rust-資料.sql");
    assert_eq!(restored.parts[0].content, b"SELECT 42;");
    assert_eq!(restored.parts[1].path, "source/rust-é.txt");
    assert_eq!(restored.parts[1].content, [0, 127, 128, 255]);
    assert_eq!(restored.parts[1].mode, Some(0o711));
    assert_eq!(
        restored.parts[1].meta.as_ref().unwrap()["source"],
        "typescript"
    );
}

#[tokio::test]
async fn archive_storage_refuses_unsafe_parts_and_does_not_report_corruption_as_restorable() {
    let temp = TestRoot::new();
    let uploads = Filesystem::open(&temp.0, NonZeroU64::new(65536).unwrap())
        .await
        .unwrap();
    let storage = ObjectStorage::new(Arc::new(uploads.clone()), options()).unwrap();
    assert_eq!(
        storage.archive(input(Vec::new())).await.err(),
        Some(Error::MissingPart)
    );
    for path in [
        "/rust-absolute",
        "rust//entry",
        "rust\\separator",
        "rust/../entry",
        "rust/ space",
    ] {
        assert_eq!(
            storage
                .archive(input(vec![part(path, b"rust", None)]))
                .await
                .err(),
            Some(Error::UnsafePath)
        );
    }
    let colliding = input(vec![
        part("Rust/Mémo", b"first", None),
        part("rust/me\u{301}mo", b"second", None),
    ]);
    assert_eq!(
        storage.archive(colliding).await.err(),
        Some(Error::DuplicatePath)
    );
    let mut required = input(vec![part("source/rust-present", b"rust", None)]);
    required.required_paths = vec!["source/rust-required".into()];
    assert_eq!(
        storage.archive(required).await.err(),
        Some(Error::MissingPart)
    );
    let saved = storage
        .archive(input(vec![part("source/rust-safe", b"rust bytes", None)]))
        .await
        .unwrap();
    std::fs::write(
        uploads.upload_path().join(&saved.storage_id),
        b"rust-invalid-gzip",
    )
    .unwrap();
    assert_eq!(
        storage.status(&saved.storage_id).await.err(),
        Some(Error::InvalidArtifact)
    );
    assert_eq!(
        storage.restore(restore(&saved.storage_id)).await.err(),
        Some(Error::InvalidArtifact)
    );
    let no_readback = ObjectStorage::new(Arc::new(NoReadBack(uploads.clone())), options()).unwrap();
    let report = no_readback
        .archive(input(vec![part("source/rust-upload", b"rust", None)]))
        .await
        .unwrap();
    assert!(!report.verified() && !report.verification.downloaded);
    assert!(report.verification.error.is_some());
    let cleanup = report.orphan_cleanup.unwrap();
    assert!(cleanup.attempted && cleanup.deleted && cleanup.error.is_none());
    assert!(
        uploads
            .get_file(&report.storage_id)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn archive_storage_accepts_explicit_empty_archives_and_keeps_skipped_readbacks() {
    let root = TestRoot::new();
    let uploads = Filesystem::open(&root.0, NonZeroU64::new(65536).unwrap())
        .await
        .unwrap();
    let default = ObjectStorage::new(Arc::new(uploads.clone()), options()).unwrap();
    let mut zero = input(vec![part("source/rust-part", b"allowed content", None)]);
    zero.min_parts = Some(0);
    assert_eq!(default.archive(zero).await.err(), Some(Error::InvalidInput));

    let empty = ObjectStorage::new(
        Arc::new(uploads.clone()),
        Options {
            allow_empty: true,
            ..options()
        },
    )
    .unwrap();
    let saved = empty.archive(input(Vec::new())).await.unwrap();
    assert!(saved.verified());
    assert!(
        empty
            .restore(restore(&saved.storage_id))
            .await
            .unwrap()
            .parts
            .is_empty()
    );

    let skipped = ObjectStorage::new(
        Arc::new(uploads.clone()),
        Options {
            verify_on_archive: false,
            ..options()
        },
    )
    .unwrap();
    let saved = skipped
        .archive(input(vec![part("source/rust-skip", b"kept", None)]))
        .await
        .unwrap();
    assert!(!saved.verified());
    assert!(!saved.orphan_cleanup.unwrap().attempted);
    assert!(uploads.get_file(&saved.storage_id).await.unwrap().is_some());
    assert_eq!(
        skipped
            .restore(restore(&saved.storage_id))
            .await
            .unwrap()
            .parts[0]
            .content,
        b"kept"
    );
}

#[tokio::test]
async fn archive_storage_enforces_empty_ids_tamper_guards_and_orphan_cleanup_errors() {
    let root = TestRoot::new();
    let uploads = Filesystem::open(&root.0, NonZeroU64::new(128 * 1024).unwrap())
        .await
        .unwrap();
    let delete_calls = Arc::new(AtomicUsize::new(0));
    let guarded_uploads = Arc::new(DeleteCountingUploads {
        inner: uploads.clone(),
        delete_calls: delete_calls.clone(),
        fail_read: false,
        fail_delete: false,
    });
    let storage = ObjectStorage::new(guarded_uploads, options()).unwrap();

    // Empty storage_id fails with InvalidInput without invoking storage delete/read.
    assert_eq!(
        storage.restore(restore("")).await.err(),
        Some(Error::InvalidInput)
    );
    assert_eq!(storage.remove("").await.err(), Some(Error::InvalidInput));
    assert_eq!(delete_calls.load(Ordering::SeqCst), 0);

    // Zero size bounds are rejected at construction.
    assert_eq!(
        ObjectStorage::new(
            Arc::new(uploads.clone()),
            Options {
                max_artifact_bytes: 0,
                ..options()
            },
        )
        .err(),
        Some(Error::InvalidInput)
    );

    // A legitimate caller part named `manifest.json` lives under `parts/manifest.json` and round-trips cleanly.
    let saved = storage
        .archive(input(vec![part("manifest.json", b"caller-manifest", None)]))
        .await
        .unwrap();
    assert!(saved.verified());
    let restored = storage.restore(restore(&saved.storage_id)).await.unwrap();
    assert_eq!(restored.parts[0].path, "manifest.json");
    assert_eq!(restored.parts[0].content, b"caller-manifest");

    // Extract raw manifest + tar entries from the stored artifact to craft targeted tamper scenarios.
    let raw_gz = std::fs::read(uploads.upload_path().join(&saved.storage_id)).unwrap();
    let mut raw_tar = Vec::new();
    GzDecoder::new(Cursor::new(&raw_gz))
        .read_to_end(&mut raw_tar)
        .unwrap();
    let mut manifest_bytes = Vec::new();
    let mut part_bytes = Vec::new();
    for entry in Archive::new(Cursor::new(&raw_tar)).entries().unwrap() {
        let mut entry = entry.unwrap();
        let path = entry.path().unwrap().to_string_lossy().into_owned();
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf).unwrap();
        if path == "manifest.json" {
            manifest_bytes = buf;
        } else {
            part_bytes = buf;
        }
    }
    let orig_manifest: Value = serde_json::from_slice(&manifest_bytes).unwrap();

    let repack = |entries: Vec<(&str, EntryType, Vec<u8>)>| -> Vec<u8> {
        let mut builder = Builder::new(Vec::new());
        for (path, kind, data) in entries {
            let mut header = Header::new_ustar();
            header.set_path(path).unwrap();
            header.set_entry_type(kind);
            header.set_mode(0o644);
            header.set_size(if kind == EntryType::Directory {
                0
            } else {
                data.len() as u64
            });
            header.set_cksum();
            if kind == EntryType::Directory {
                builder.append(&header, Cursor::new(Vec::new())).unwrap();
            } else {
                builder.append(&header, Cursor::new(data)).unwrap();
            }
        }
        let tar_bytes = builder.into_inner().unwrap();
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(&tar_bytes).unwrap();
        gz.finish().unwrap()
    };

    // 1. Tampered projectId in manifest fails both status() and restore() via digest mismatch.
    let mut forged_owner = orig_manifest.clone();
    forged_owner["projectId"] = Value::String("attacker-project".into());
    std::fs::write(
        uploads.upload_path().join(&saved.storage_id),
        repack(vec![
            (
                "manifest.json",
                EntryType::Regular,
                serde_json::to_vec(&forged_owner).unwrap(),
            ),
            (
                "parts/manifest.json",
                EntryType::Regular,
                part_bytes.clone(),
            ),
        ]),
    )
    .unwrap();
    assert_eq!(
        storage.status(&saved.storage_id).await.err(),
        Some(Error::InvalidArtifact)
    );
    assert_eq!(
        storage.restore(restore(&saved.storage_id)).await.err(),
        Some(Error::InvalidArtifact)
    );

    // 2. Undeclared manifest field (`restoreHint`) is refused by closed schema.
    let mut extra_field = orig_manifest.clone();
    extra_field["restoreHint"] = Value::String("unauthenticated".into());
    std::fs::write(
        uploads.upload_path().join(&saved.storage_id),
        repack(vec![
            (
                "manifest.json",
                EntryType::Regular,
                serde_json::to_vec(&extra_field).unwrap(),
            ),
            (
                "parts/manifest.json",
                EntryType::Regular,
                part_bytes.clone(),
            ),
        ]),
    )
    .unwrap();
    assert_eq!(
        storage.restore(restore(&saved.storage_id)).await.err(),
        Some(Error::InvalidArtifact)
    );

    // 3. Unsupported format versions (<3 or >3) yield UnsupportedFormat.
    for bad_ver in [2_u64, 4_u64] {
        let mut ver_manifest = orig_manifest.clone();
        ver_manifest["formatVersion"] = Value::from(bad_ver);
        std::fs::write(
            uploads.upload_path().join(&saved.storage_id),
            repack(vec![
                (
                    "manifest.json",
                    EntryType::Regular,
                    serde_json::to_vec(&ver_manifest).unwrap(),
                ),
                (
                    "parts/manifest.json",
                    EntryType::Regular,
                    part_bytes.clone(),
                ),
            ]),
        )
        .unwrap();
        assert_eq!(
            storage.restore(restore(&saved.storage_id)).await.err(),
            Some(Error::UnsupportedFormat)
        );
    }

    // 4. Stowaway member outside `manifest.json` / `parts/` is refused.
    std::fs::write(
        uploads.upload_path().join(&saved.storage_id),
        repack(vec![
            ("manifest.json", EntryType::Regular, manifest_bytes.clone()),
            (
                "parts/manifest.json",
                EntryType::Regular,
                part_bytes.clone(),
            ),
            ("stowaway.txt", EntryType::Regular, b"hidden".to_vec()),
        ]),
    )
    .unwrap();
    assert_eq!(
        storage.restore(restore(&saved.storage_id)).await.err(),
        Some(Error::InvalidArtifact)
    );

    // 5. Directory member under `parts/` is refused.
    std::fs::write(
        uploads.upload_path().join(&saved.storage_id),
        repack(vec![
            ("manifest.json", EntryType::Regular, manifest_bytes.clone()),
            ("parts/dir/", EntryType::Directory, Vec::new()),
            (
                "parts/manifest.json",
                EntryType::Regular,
                part_bytes.clone(),
            ),
        ]),
    )
    .unwrap();
    assert_eq!(
        storage.restore(restore(&saved.storage_id)).await.err(),
        Some(Error::InvalidArtifact)
    );

    // 6. Failed verification + failed orphan delete reports cleanup error without masking verification failure.
    let failing_cleanup = ObjectStorage::new(
        Arc::new(DeleteCountingUploads {
            inner: uploads.clone(),
            delete_calls: Arc::new(AtomicUsize::new(0)),
            fail_read: true,
            fail_delete: true,
        }),
        options(),
    )
    .unwrap();
    let result = failing_cleanup
        .archive(input(vec![part("source/file.txt", b"payload", None)]))
        .await
        .unwrap();
    assert!(!result.verified());
    assert!(result.verification.error.is_some());
    let orphan = result.orphan_cleanup.unwrap();
    assert!(orphan.attempted && !orphan.deleted && orphan.error.is_some());

    // 7. Size cap on encode rejects oversized parts cleanly.
    let tiny = ObjectStorage::new(
        Arc::new(uploads),
        Options {
            max_artifact_bytes: 1024,
            max_uncompressed_bytes: 16,
            allow_empty: false,
            verify_on_archive: true,
        },
    )
    .unwrap();
    assert_eq!(
        tiny.archive(input(vec![part("source/big.bin", &[b'a'; 64], None)]))
            .await
            .err(),
        Some(Error::SizeLimit)
    );
}

struct DeleteCountingUploads {
    inner: Filesystem,
    delete_calls: Arc<AtomicUsize>,
    fail_read: bool,
    fail_delete: bool,
}

#[async_trait]
impl UploadProvider for DeleteCountingUploads {
    async fn upload(&self, upload: Upload) -> Result<UploadedFile, UploadError> {
        self.inner.upload(upload).await
    }

    async fn get_file(&self, id: &str) -> Result<Option<FileStream>, UploadError> {
        if self.fail_read {
            return Err(UploadError::Unavailable);
        }
        self.inner.get_file(id).await
    }

    async fn delete_file(&self, id: &str) -> Result<(), UploadError> {
        self.delete_calls.fetch_add(1, Ordering::SeqCst);
        if self.fail_delete {
            return Err(UploadError::Unavailable);
        }
        self.inner.delete_file(id).await
    }

    async fn ping(&self) -> Result<(), UploadError> {
        self.inner.ping().await
    }
}

#[tokio::test]
#[ignore = "requires an isolated loopback MinIO instance"]
async fn archive_storage_minio_live_reads_back_restores_and_removes_versioned_archive() {
    let variable = |name: &str| {
        std::env::var(name).unwrap_or_else(|_| panic!("set {name} for MinIO contract"))
    };
    let endpoint = Url::parse(&variable("MOLECULE_TEST_MINIO_URL"))
        .unwrap_or_else(|_| panic!("invalid MinIO fixture endpoint"));
    assert_eq!(
        endpoint.host_str(),
        Some("127.0.0.1"),
        "use a loopback MinIO endpoint"
    );
    let client = Connection {
        endpoint: Some(endpoint),
        region: "us-east-1".into(),
        credentials: Credentials::new(
            variable("MOLECULE_TEST_MINIO_ACCESS_KEY"),
            variable("MOLECULE_TEST_MINIO_SECRET_KEY"),
            None,
            None,
            "rust-archive-fixture",
        ),
        force_path_style: true,
    }
    .open()
    .unwrap();
    let id = Uuid::new_v4().simple();
    let bucket = format!("rust-archive-{id}");
    let prefix = format!("rust-archive-{id}/");
    let uploads = Arc::new(
        Uploads::new(
            client.clone(),
            bucket.clone(),
            prefix.clone(),
            NonZeroUsize::new(65536).unwrap(),
        )
        .unwrap(),
    );
    let provider = ObjectStorage::new(uploads.clone(), options()).unwrap();
    client
        .create_bucket()
        .bucket(&bucket)
        .send()
        .await
        .unwrap_or_else(|_| panic!("could not create MinIO archive fixture bucket"));
    let contents = b"rust MinIO archive fixture";
    let saved = provider
        .archive(input(vec![part("source/rust-minio.txt", contents, None)]))
        .await
        .unwrap();
    let metadata = uploads.head_file(&saved.storage_id).await.unwrap().unwrap();
    let restored = provider.restore(restore(&saved.storage_id)).await.unwrap();
    let status = provider.status(&saved.storage_id).await.unwrap().unwrap();
    provider.remove(&saved.storage_id).await.unwrap();
    let removed = provider.status(&saved.storage_id).await.unwrap();
    client
        .delete_bucket()
        .bucket(bucket)
        .send()
        .await
        .unwrap_or_else(|_| panic!("could not remove empty MinIO archive fixture bucket"));

    assert!(saved.storage_id.starts_with(&prefix));
    assert!(saved.verified());
    assert_eq!(metadata.bytes, saved.bytes);
    assert_eq!(status.manifest.parts.sha256, saved.manifest.parts.sha256);
    assert_eq!(restored.parts[0].content, contents);
    assert_eq!(restored.parts[0].path, "source/rust-minio.txt");
    assert!(removed.is_none());
}

struct NoReadBack(Filesystem);

#[async_trait]
impl UploadProvider for NoReadBack {
    async fn upload(&self, upload: Upload) -> Result<UploadedFile, UploadError> {
        self.0.upload(upload).await
    }

    async fn get_file(&self, _id: &str) -> Result<Option<FileStream>, UploadError> {
        Ok(None)
    }

    async fn delete_file(&self, id: &str) -> Result<(), UploadError> {
        self.0.delete_file(id).await
    }

    async fn ping(&self) -> Result<(), UploadError> {
        self.0.ping().await
    }
}

fn input(parts: Vec<Part>) -> ArchiveInput {
    ArchiveInput {
        project_id: "rust-owned-project".into(),
        parts,
        metadata: Some(Metadata::from([("runtime".into(), "rust".into())])),
        min_parts: None,
        required_paths: Vec::new(),
    }
}

fn part(path: &str, content: &[u8], mode: Option<u32>) -> Part {
    Part {
        path: path.to_owned(),
        content: content.to_vec(),
        mode,
        kind: Some("rust-fixture".into()),
        meta: Some(Metadata::from([("origin".into(), "rust-contract".into())])),
    }
}

fn restore(id: &str) -> RestoreInput {
    RestoreInput {
        project_id: "rust-restored-project".into(),
        storage_id: id.to_owned(),
    }
}

fn options() -> Options {
    Options {
        max_artifact_bytes: 65536,
        max_uncompressed_bytes: 65536,
        allow_empty: false,
        verify_on_archive: true,
    }
}

struct TestRoot(PathBuf);

impl TestRoot {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("rust-project-archive-{}", Uuid::new_v4())))
    }
}

impl Drop for TestRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
