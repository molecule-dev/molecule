use std::{num::NonZeroU64, path::PathBuf, sync::Arc};

use async_trait::async_trait;
use molecule_api::{
    bond::Registry,
    project_archive::{
        ArchiveInput, ArchiveProvider, Error, Metadata, PROJECT_ARCHIVE, Part, RestoreInput,
        provider,
    },
    uploads::{FileStream, UPLOADS, Upload, UploadError, UploadProvider, UploadedFile},
};
use molecule_api_project_archive_object_storage::{ObjectStorage, Options};
use molecule_api_uploads_filesystem::Filesystem;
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
    let no_readback = ObjectStorage::new(Arc::new(NoReadBack(uploads)), options()).unwrap();
    let report = no_readback
        .archive(input(vec![part("source/rust-upload", b"rust", None)]))
        .await
        .unwrap();
    assert!(!report.verified() && !report.verification.downloaded);
    assert!(report.verification.error.is_some());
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
