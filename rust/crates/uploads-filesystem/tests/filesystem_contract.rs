#[cfg(unix)]
use std::process::Command;
use std::{
    fs,
    num::{NonZeroU64, NonZeroUsize},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use molecule_api::{
    bond::Registry,
    process_lifecycle::{LifecycleClient, PROCESS_LIFECYCLE, ProcessLifecycle},
    uploads::{FileStream, Upload, UploadError, UploadProvider},
};
use molecule_api_process_lifecycle::{Lifecycle, Options};
use molecule_api_uploads_filesystem::{FileDeleteError, FileStreamError, Filesystem};
#[cfg(unix)]
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires the exact published filesystem upload provider"]
async fn disk_uploads_match_published_file_metadata_and_lifecycle() {
    let scratch = TestDirectory::new();
    let root = scratch.0.join("rust-native");
    let files = Arc::new(
        Filesystem::open(&root, NonZeroU64::new(1024).unwrap())
            .await
            .unwrap(),
    );
    let ignores_uploads = fs::read(root.join(".gitignore")).unwrap() == b"*\n";
    let payload = b"rust published filesystem fixture";
    let mut request = upload(Box::pin(&payload[..]));
    request.filename = Some("🦀".repeat(1000));
    files.ping().await.unwrap();
    let uploaded = files.upload(request).await.unwrap();
    let mut metadata = serde_json::to_value(&uploaded).unwrap();
    let id = metadata.as_object_mut().unwrap().remove("id").unwrap();
    assert!(id.as_str().is_some_and(|id| Uuid::parse_str(id).is_ok()));
    let mut read_back = String::new();
    files
        .get_file(&uploaded.id)
        .await
        .unwrap()
        .unwrap()
        .read_to_string(&mut read_back)
        .await
        .unwrap();
    let mut strict_read_back = String::new();
    files
        .get_file_stream(&uploaded.id)
        .await
        .unwrap()
        .read_to_string(&mut strict_read_back)
        .await
        .unwrap();
    files.delete_file_strict(&uploaded.id).await.unwrap();
    let deleted = files.get_file(&uploaded.id).await.unwrap().is_none();
    let missing_delete =
        files.delete_file_strict(&uploaded.id).await == Err(FileDeleteError::MissingFile);
    let strict_lookup_errors = matches!(
        files.get_file_stream(&uploaded.id).await,
        Err(FileStreamError::MissingFile)
    ) && matches!(
        files.get_file_stream("../rust-outside-fixture").await,
        Err(FileStreamError::InvalidId)
    );

    let directory = Uuid::new_v4().to_string();
    let link = Uuid::new_v4().to_string();
    let outside = scratch.0.join("rust-outside-fixture");
    fs::create_dir(root.join(&directory)).unwrap();
    fs::write(&outside, "rust owned fixture").unwrap();
    std::os::unix::fs::symlink(&outside, root.join(&link)).unwrap();
    let mut refused_lookups = Vec::new();
    for id in ["../rust-outside-fixture", &directory, &link] {
        refused_lookups.push(files.get_file(id).await.unwrap().is_none());
        files.delete_file_strict(id).await.unwrap();
    }
    assert_eq!(fs::read_to_string(&outside).unwrap(), "rust owned fixture");

    let mut active = upload(Box::pin(&payload[..]));
    active.mime_type = "image/svg+xml".into();
    let active_refused = files.upload(active).await.unwrap_err() == UploadError::RefusedType;
    let (mut source, incoming) = tokio::io::duplex(64);
    let pending = upload(Box::pin(incoming));
    let cancel = pending.cancel.clone();
    let storage = files.clone();
    let writer = tokio::spawn(async move { storage.upload(pending).await });
    source.write_all(b"rust incomplete upload").await.unwrap();
    await_staging(&root, true).await;
    cancel.cancel();
    let cancelled_cleanly =
        writer.await.unwrap().unwrap_err() == UploadError::Aborted && !has_staging(&root);
    let retired = scratch.0.join("rust-offline-native");
    fs::rename(&root, &retired).unwrap();
    let readiness_failed = files.ping().await.is_err();
    fs::rename(&retired, &root).unwrap();
    let readiness_recovered = readiness_failed && files.ping().await.is_ok();

    let module = std::env::var_os("MOLECULE_TEST_UPLOADS_FILESYSTEM_JS_MODULE").unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/filesystem-reference.mjs");
    let receipt = scratch.0.join("rust-filesystem-reference.json");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(fixture)
        .arg(module)
        .arg(scratch.0.join("rust-published"))
        .arg(&receipt)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published filesystem upload fixture failed"
    );
    let reference: Value = serde_json::from_slice(&fs::read(receipt).unwrap()).unwrap();
    assert_eq!(
        reference,
        json!({
            "metadata": metadata, "readBack": read_back, "strictReadBack": strict_read_back,
            "deleted": deleted, "missingDelete": missing_delete, "strictLookupErrors": strict_lookup_errors,
            "refusedLookups": refused_lookups, "activeRefused": active_refused,
            "cancelledCleanly": cancelled_cleanly, "ignoresUploads": ignores_uploads,
            "readinessRecovered": readiness_recovered
        })
    );
}

#[tokio::test]
async fn disk_storage_preserves_files_and_refuses_unsafe_or_over_limit_inputs() {
    let scratch = TestDirectory::new();
    let root = scratch.0.join("rust-uploads");
    let files = Filesystem::open(&root, limit()).await.unwrap();
    assert_eq!(files.upload_path(), fs::canonicalize(&root).unwrap());
    assert_eq!(fs::read(root.join(".gitignore")).unwrap(), b"*\n");

    let payload = b"rust fixture payload";
    let mut request = upload(Box::pin(&payload[..]));
    request.filename = Some("🦀".repeat(1000));
    let uploaded = files.upload(request).await.unwrap();
    assert!(uploaded.uploaded);
    assert!(Uuid::parse_str(&uploaded.id).is_ok());
    assert_eq!(uploaded.filename.encode_utf16().count(), 1023);
    assert!(uploaded.filename.ends_with('\u{fffd}'));
    assert_eq!(uploaded.fieldname, "rust-file");
    assert_eq!(uploaded.mimetype, "text/plain");
    assert_eq!(uploaded.size, payload.len() as u64);
    assert_eq!(files.size(&uploaded.id).await.unwrap(), Some(uploaded.size));
    assert_eq!(fs::read(root.join(&uploaded.id)).unwrap(), payload);

    let reopened = Filesystem::open(&root, limit()).await.unwrap();
    let mut stream = reopened.get_file(&uploaded.id).await.unwrap().unwrap();
    let mut data = Vec::new();
    stream.read_to_end(&mut data).await.unwrap();
    assert_eq!(data, payload);
    drop(stream);

    let overflow = [0u8; 33];
    let too_large = files
        .upload(upload(Box::pin(std::io::Cursor::new(overflow))))
        .await;
    assert_eq!(too_large.unwrap_err(), UploadError::TooLarge);
    let mut public = upload(Box::pin(&payload[..]));
    public.mime_type = "IMAGE/SVG+XML; charset=utf-8".into();
    assert_eq!(
        files.upload(public).await.unwrap_err(),
        UploadError::RefusedType
    );
    let mut privileged = upload(Box::pin(&payload[..]));
    privileged.mime_type = "image/svg+xml".into();
    privileged.allow_active_types = true;
    let active = files.upload(privileged).await.unwrap();
    assert_eq!(active.mimetype, "image/svg+xml");
    files.delete_file(&active.id).await.unwrap();

    for id in [".gitignore", "../rust-private", "rust-unsupported", ""] {
        assert!(files.get_file(id).await.unwrap().is_none());
        files.delete_file(id).await.unwrap();
    }
    let directory = Uuid::new_v4().to_string();
    fs::create_dir(root.join(&directory)).unwrap();
    assert!(reopened.get_file(&directory).await.unwrap().is_none());
    files.delete_file(&directory).await.unwrap();
    assert!(root.join(&directory).is_dir());
    #[cfg(unix)]
    {
        let outside = scratch.0.join("rust-private");
        fs::write(&outside, b"only local fixture").unwrap();
        let symlink = Uuid::new_v4().to_string();
        std::os::unix::fs::symlink(&outside, root.join(&symlink)).unwrap();
        assert!(reopened.get_file(&symlink).await.unwrap().is_none());
        files.delete_file(&symlink).await.unwrap();
        assert!(root.join(&symlink).is_symlink());
    }

    files.delete_file(&uploaded.id).await.unwrap();
    files.delete_file(&uploaded.id).await.unwrap();
    assert!(files.get_file(&uploaded.id).await.unwrap().is_none());
    assert_eq!(fs::read(root.join(".gitignore")).unwrap(), b"*\n");
    assert!(!has_staging(&root));
}

#[tokio::test]
async fn strict_filesystem_reads_and_deferred_readiness_keep_application_ownership() {
    let scratch = TestDirectory::new();
    let path = scratch.0.join("rust-existing-uploads");
    fs::create_dir(&path).unwrap();
    fs::write(path.join(".gitignore"), b"rust-owned-pattern\n").unwrap();
    let storage = Filesystem::open(&path, limit()).await.unwrap();
    assert_eq!(
        fs::read(path.join(".gitignore")).unwrap(),
        b"rust-owned-pattern\n"
    );
    assert!(matches!(
        storage.get_file_stream("rust-invalid").await,
        Err(FileStreamError::InvalidId)
    ));
    let absent = Uuid::new_v4().to_string();
    assert!(matches!(
        storage.get_file_stream(&absent).await,
        Err(FileStreamError::MissingFile)
    ));
    assert!(storage.get_file(&absent).await.unwrap().is_none());
    assert_eq!(
        storage.delete_file_strict(&absent).await,
        Err(FileDeleteError::MissingFile)
    );
    let bytes = b"rust filesystem";
    let file = storage
        .upload(upload(Box::pin(bytes.as_slice())))
        .await
        .unwrap();
    let mut received = Vec::new();
    storage
        .get_file_stream(&file.id)
        .await
        .unwrap()
        .read_to_end(&mut received)
        .await
        .unwrap();
    assert_eq!(received, bytes);
    let (first, second) = tokio::join!(
        storage.delete_file_strict(&file.id),
        storage.delete_file_strict(&file.id),
    );
    assert!(matches!(
        (first, second),
        (Ok(()), Err(FileDeleteError::MissingFile)) | (Err(FileDeleteError::MissingFile), Ok(()))
    ));
    storage.delete_file(&file.id).await.unwrap();

    let registry = Registry::default();
    let client = LifecycleClient::new(&registry);
    assert!(!client.has_provider());
    let unregister = storage.register_lifecycle(&registry);
    let lifecycle = Arc::new(Lifecycle::new(Options {
        consecutive_ready_passes: NonZeroUsize::MIN,
        ..Options::default()
    }));
    client.set_provider(lifecycle.clone()).unwrap();
    lifecycle.run_warmup().await;
    lifecycle.mark_ready();
    assert!(
        lifecycle
            .readiness()
            .await
            .checks
            .iter()
            .any(|check| check.name == "storage" && check.ok && !check.critical)
    );
    unregister();
    assert!(
        lifecycle
            .readiness()
            .await
            .checks
            .iter()
            .all(|check| check.name != "storage")
    );
    storage.delete_file(&file.id).await.unwrap();
}

#[tokio::test]
async fn disk_storage_removes_cancelled_and_dropped_writes_and_reports_readiness() {
    let scratch = TestDirectory::new();
    let path = scratch.0.join("rust-uploads");
    let files = Filesystem::open(&path, limit()).await.unwrap();
    let registry = Registry::default();
    assert!(files.register_readiness(&registry).is_none());
    let lifecycle = Arc::new(Lifecycle::new(Options {
        consecutive_ready_passes: NonZeroUsize::new(1).unwrap(),
        ..Options::default()
    }));
    registry.bond(PROCESS_LIFECYCLE, lifecycle.clone());
    let _storage_check = files.register_readiness(&registry).unwrap();
    lifecycle.run_warmup().await;
    lifecycle.mark_ready();
    let report = lifecycle.readiness().await;
    let check = report
        .checks
        .iter()
        .find(|check| check.name == "storage")
        .unwrap();
    assert!(report.ready && check.ok && !check.critical);

    let (mut source, input) = tokio::io::duplex(8);
    let request = upload(Box::pin(input));
    let cancel = request.cancel.clone();
    let storage = files.clone();
    let task = tokio::spawn(async move { storage.upload(request).await });
    source.write_all(b"rust").await.unwrap();
    await_staging(&path, true).await;
    cancel.cancel();
    assert_eq!(task.await.unwrap().unwrap_err(), UploadError::Aborted);
    await_staging(&path, false).await;

    let (_source, input) = tokio::io::duplex(8);
    let storage = files.clone();
    let task = tokio::spawn(async move { storage.upload(upload(Box::pin(input))).await });
    await_staging(&path, true).await;
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    await_staging(&path, false).await;
    assert_eq!(fs::read_dir(&path).unwrap().count(), 1);

    let retired = scratch.0.join("rust-retired");
    fs::rename(&path, &retired).unwrap();
    let report = lifecycle.readiness().await;
    let check = report
        .checks
        .iter()
        .find(|check| check.name == "storage")
        .unwrap();
    assert!(report.ready && !check.ok && !check.critical);
}

fn upload(stream: FileStream) -> Upload {
    Upload {
        stream,
        fieldname: "rust-file".into(),
        filename: Some("rust.txt".into()),
        encoding: "7bit".into(),
        mime_type: "text/plain".into(),
        allow_active_types: false,
        cancel: CancellationToken::new(),
    }
}

fn has_staging(path: &Path) -> bool {
    fs::read_dir(path).unwrap().any(|entry| {
        entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".rust-upload-")
    })
}

async fn await_staging(path: &Path, expected: bool) {
    tokio::time::timeout(Duration::from_secs(2), async {
        while has_staging(path) != expected {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

fn limit() -> NonZeroU64 {
    NonZeroU64::new(32).unwrap()
}

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("rust-filesystem-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
