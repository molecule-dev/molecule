use std::{
    fs,
    num::NonZeroU64,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, BondFailures, Event, PageView, User},
    bond::Registry,
    uploads::{FileStream, Upload, UploadError, UploadProvider, UploadedFile},
};
use molecule_api_uploads_filesystem::Filesystem;
use molecule_api_uploads_mirror::{
    Mirror, MirrorCopy, Operation, Presence, Target, TargetFailure, decode_id, encode_id,
    is_mirror_id,
};
use tokio::{
    io::{self, AsyncReadExt, AsyncWriteExt},
    sync::{Notify, mpsc},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[tokio::test]
async fn mirror_streams_to_disks_and_preserves_preference_locate_and_legacy_ids() {
    let temp = Temp::new();
    let first = Arc::new(disk(&temp.0.join("rust-first")).await);
    let second = Arc::new(disk(&temp.0.join("rust-second")).await);
    let mirror = Mirror::new(
        vec![
            Target::required("primary", first.clone()),
            Target::required("secondary", second.clone()),
        ],
        None,
    )
    .unwrap();
    assert_eq!(
        mirror.targets().collect::<Vec<_>>(),
        [("primary", true), ("secondary", true)]
    );
    let data = vec![b'r'; 128 * 1024];
    let file = mirror
        .upload(request(Box::pin(std::io::Cursor::new(data.clone()))))
        .await
        .unwrap();
    assert_eq!(file.size, data.len() as u64);
    let copies = decode_id(&file.id).unwrap();
    assert_eq!(
        copies.iter().map(|c| c.target.as_str()).collect::<Vec<_>>(),
        ["primary", "secondary"]
    );
    assert_eq!(encode_id(&copies).unwrap(), file.id);
    assert_eq!(read(&*first, &copies[0].id).await, data);
    assert_eq!(read(&*second, &copies[1].id).await, data);
    assert_eq!(
        mirror
            .locate(&file.id)
            .await
            .iter()
            .map(|choice| choice.present)
            .collect::<Vec<_>>(),
        [Presence::Present, Presence::Present]
    );

    fs::write(first.upload_path().join(&copies[0].id), b"rust preferred").unwrap();
    let reversed = encode_id(&[copies[1].clone(), copies[0].clone()]).unwrap();
    assert_eq!(read(&mirror, &reversed).await, b"rust preferred");
    first.delete_file(&copies[0].id).await.unwrap();
    assert_eq!(read(&mirror, &file.id).await, data);
    assert_eq!(read(&mirror, &copies[1].id).await, data);
    let absent = encode_id(&[MirrorCopy {
        target: "removed".into(),
        id: copies[1].id.clone(),
    }])
    .unwrap();
    assert!(matches!(
        mirror.get_file(&absent).await,
        Err(UploadError::InvalidConfiguration)
    ));
    assert_eq!(mirror.locate(&absent).await[0].present, Presence::Unknown);
    assert_eq!(
        mirror.delete_file(&absent).await,
        Err(UploadError::InvalidConfiguration)
    );
    mirror.delete_file(&file.id).await.unwrap();
    assert_eq!(mirror.head_exists(&file.id).await.unwrap(), Some(false));
    assert!(mirror.get_file(&file.id).await.unwrap().is_none());
}

#[tokio::test]
async fn mirror_required_failures_roll_back_and_optional_failures_keep_complete_objects() {
    let temp = Temp::new();
    let primary = Arc::new(disk(&temp.0.join("rust-primary")).await);
    let reporter = Arc::new(Mutex::new(Vec::<TargetFailure>::new()));
    let notify = reporter.clone();
    let mirror = Mirror::new(
        vec![
            Target::required("primary", primary.clone()),
            Target {
                name: "optional".into(),
                provider: Arc::new(Failing::default()),
                required: false,
            },
        ],
        Some(Arc::new(move |failure| {
            notify.lock().unwrap().push(failure)
        })),
    )
    .unwrap();
    let bytes = vec![b'x'; 96 * 1024];
    let outcome = mirror
        .upload(request(Box::pin(std::io::Cursor::new(bytes.clone()))))
        .await
        .unwrap();
    let copies = decode_id(&outcome.id).unwrap();
    assert_eq!(copies.len(), 1);
    assert_eq!(copies[0].target, "primary");
    assert_eq!(read(&mirror, &outcome.id).await, bytes);
    let failures = reporter.lock().unwrap().clone();
    assert_eq!(
        failures,
        [TargetFailure {
            target: "optional".into(),
            operation: Operation::Upload,
            error: UploadError::TooLarge
        }]
    );
    mirror.abort_stored(&outcome.id).await.unwrap();
    assert_eq!(files(&primary), 0);

    let has_uploaded = Arc::new(Notify::new());
    let tracked_disk = Arc::new(Observed {
        target: primary.clone(),
        done: has_uploaded.clone(),
    });
    let mirror = Mirror::new(
        vec![
            Target::required("primary", tracked_disk),
            Target::required(
                "required",
                Arc::new(Failing {
                    wait_for: Some(has_uploaded),
                    ..Failing::default()
                }),
            ),
        ],
        None,
    )
    .unwrap();
    let error = mirror
        .upload(request(Box::pin(&b"rust rollback"[..])))
        .await;
    assert_eq!(error.unwrap_err(), UploadError::TooLarge);
    assert_eq!(files(&primary), 0);
}

#[tokio::test]
async fn mirror_reports_target_failures_during_read_fallback_and_deletion() {
    let temp = Temp::new();
    let backup = Arc::new(disk(&temp.0.join("rust-backup")).await);
    let file = backup
        .upload(request(Box::pin(&b"rust backup"[..])))
        .await
        .unwrap();
    let failures = Arc::new(Mutex::new(Vec::<TargetFailure>::new()));
    let notify = failures.clone();
    let reporter = Arc::new(move |event| notify.lock().unwrap().push(event));
    let first = Arc::new(Failing {
        fail_reads_and_deletes: true,
        ..Failing::default()
    });
    let encoded = encode_id(&[
        MirrorCopy {
            target: "primary".into(),
            id: "rust-primary-file".into(),
        },
        MirrorCopy {
            target: "backup".into(),
            id: file.id.clone(),
        },
    ])
    .unwrap();
    let tolerant = Mirror::new(
        vec![
            Target {
                name: "primary".into(),
                provider: first.clone(),
                required: false,
            },
            Target::required("backup", backup.clone()),
        ],
        Some(reporter.clone()),
    )
    .unwrap();
    assert_eq!(read(&tolerant, &encoded).await, b"rust backup");
    tolerant.delete_file(&encoded).await.unwrap();
    assert!(backup.get_file(&file.id).await.unwrap().is_none());
    assert!(matches!(
        tolerant.get_file(&encoded).await,
        Err(UploadError::Unavailable)
    ));
    let strict = Mirror::new(
        vec![
            Target::required("primary", first),
            Target::required("backup", backup),
        ],
        Some(reporter),
    )
    .unwrap();
    assert_eq!(
        strict.delete_file(&encoded).await,
        Err(UploadError::Unavailable)
    );
    let outcomes = failures.lock().unwrap();
    assert_eq!(
        outcomes
            .iter()
            .map(|failure| failure.operation)
            .collect::<Vec<_>>(),
        [
            Operation::Get,
            Operation::Delete,
            Operation::Get,
            Operation::Delete
        ]
    );
    assert!(outcomes.iter().all(|failure| failure.target == "primary"));
}

#[tokio::test]
async fn mirror_propagates_cancellation_and_validates_node_compatible_ids() {
    let temp = Temp::new();
    let primary = Arc::new(disk(&temp.0.join("rust-primary")).await);
    let secondary = Arc::new(disk(&temp.0.join("rust-secondary")).await);
    let mirror = Arc::new(
        Mirror::new(
            vec![
                Target::required("primary", primary.clone()),
                Target::required("secondary", secondary.clone()),
            ],
            None,
        )
        .unwrap(),
    );
    let (mut writer, reader) = io::duplex(8);
    let input = request(Box::pin(reader));
    let cancel = input.cancel.clone();
    let task = {
        let mirror = mirror.clone();
        tokio::spawn(async move { mirror.upload(input).await })
    };
    writer.write_all(b"rust").await.unwrap();
    cancel.cancel();
    let cancelled = tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cancelled.unwrap_err(), UploadError::Aborted);
    assert_eq!(files(&primary) + files(&secondary), 0);

    let expected = "mir1.W1sicHJpbWFyeSIsInJ1c3QtZmlsZSJdXQ";
    let copies = [MirrorCopy {
        target: "primary".into(),
        id: "rust-file".into(),
    }];
    assert_eq!(encode_id(&copies).as_deref(), Some(expected));
    assert_eq!(decode_id(expected).unwrap(), copies);
    assert!(decode_id("mir1.W10").is_none());
    assert!(decode_id("mir1.invalid!").is_none());
    assert!(encode_id(&[copies[0].clone(), copies[0].clone()]).is_none());
    assert!(Mirror::new(vec![Target::required("", primary)], None).is_err());
}

struct FailureCollector(mpsc::UnboundedSender<Event>);

#[async_trait]
impl Analytics for FailureCollector {
    async fn identify(&self, _user: User) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        let _ = self.0.send(event);
        Ok(())
    }

    async fn page(&self, _page: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn flush(&self) -> Result<(), AnalyticsError> {
        Ok(())
    }
}

struct CloseTracker {
    inner: Arc<Filesystem>,
    closed: Arc<AtomicUsize>,
    fail_head: bool,
}

#[async_trait]
impl UploadProvider for CloseTracker {
    async fn upload(&self, upload: Upload) -> Result<UploadedFile, UploadError> {
        self.inner.upload(upload).await
    }

    async fn get_file(&self, id: &str) -> Result<Option<FileStream>, UploadError> {
        self.inner.get_file(id).await
    }

    async fn delete_file(&self, id: &str) -> Result<(), UploadError> {
        self.inner.delete_file(id).await
    }

    async fn head_exists(&self, id: &str) -> Result<Option<bool>, UploadError> {
        if self.fail_head {
            return Err(UploadError::Unavailable);
        }
        self.inner.head_exists(id).await
    }

    async fn ping(&self) -> Result<(), UploadError> {
        self.inner.ping().await
    }

    async fn close(&self) -> Result<(), UploadError> {
        self.closed.fetch_add(1, Ordering::SeqCst);
        self.inner.close().await
    }
}

#[tokio::test]
async fn mirror_tracks_bond_failures_closes_targets_handles_all_optional_failure_and_suppresses_abort_alerts()
 {
    let temp = Temp::new();
    let primary = Arc::new(disk(&temp.0.join("rust-primary")).await);
    let closed = Arc::new(AtomicUsize::new(0));
    let tracked = Arc::new(CloseTracker {
        inner: primary.clone(),
        closed: closed.clone(),
        fail_head: true,
    });

    let registry = Arc::new(Registry::default());
    let (tx, mut rx) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(FailureCollector(tx)));
    let bond_failures = Arc::new(BondFailures::attached(&registry));
    let reporter_events = Arc::new(Mutex::new(Vec::<TargetFailure>::new()));
    let reporter_sink = reporter_events.clone();

    // Panicking reporter callback must never break the operation.
    let mirror = Mirror::new(
        vec![
            Target::required("primary", tracked),
            Target::optional("opt", Arc::new(Failing::default())),
        ],
        Some(Arc::new(move |failure| {
            reporter_sink.lock().unwrap().push(failure);
            panic!("reporter panic must be contained");
        })),
    )
    .unwrap()
    .with_failure_tracking(bond_failures.clone());

    // Optional target fails while required target succeeds -> bond failure tracked & id omits failed target.
    let saved = mirror
        .upload(request(Box::pin(&b"hello mirror"[..])))
        .await
        .unwrap();
    assert!(is_mirror_id(&saved.id));
    assert!(mirror.is_mirror_id(&saved.id));
    assert!(!is_mirror_id("raw-legacy-id"));
    assert_eq!(mirror.parse_id(&saved.id).unwrap().len(), 1);
    let upload_evt = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let upload_props = upload_evt.properties.as_ref().unwrap();
    assert_eq!(upload_props["bond"], "uploads-mirror");
    assert_eq!(upload_props["operation"], "upload");
    assert_eq!(upload_props["errorName"], "UploadTooLargeError");

    // locate() with a throwing head_exists reports bond failure ("head") and returns Presence::Unknown.
    let locs = mirror.locate(&saved.id).await;
    assert_eq!(locs[0].present, Presence::Unknown);
    let head_evt = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(head_evt.properties.as_ref().unwrap()["operation"], "head");

    // Active MIME type refused upfront when allow_active_types is false.
    let mut html_upload = request(Box::pin(&b"<script>"[..]));
    html_upload.mime_type = "text/html".into();
    assert_eq!(
        mirror.upload(html_upload).await.unwrap_err(),
        UploadError::RefusedType
    );

    // Deliberate caller cancellation does NOT emit target-failure alerts.
    let before_abort = reporter_events.lock().unwrap().len();
    let (mut writer, reader) = io::duplex(8);
    let cancelled_req = request(Box::pin(reader));
    let token = cancelled_req.cancel.clone();
    let mirror_arc = Arc::new(mirror);
    let m2 = mirror_arc.clone();
    let task = tokio::spawn(async move { m2.upload(cancelled_req).await });
    writer.write_all(b"ab").await.unwrap();
    token.cancel();
    assert_eq!(task.await.unwrap().unwrap_err(), UploadError::Aborted);
    assert_eq!(reporter_events.lock().unwrap().len(), before_abort);

    // close() closes all underlying targets.
    mirror_arc.close().await.unwrap();
    assert_eq!(closed.load(Ordering::SeqCst), 1);

    // All-optional mirror where every target fails must fail the upload (never return empty mirror id).
    let all_optional_fail = Mirror::new(
        vec![
            Target::optional("opt-a", Arc::new(Failing::default())),
            Target::optional("opt-b", Arc::new(Failing::default())),
        ],
        None,
    )
    .unwrap();
    assert_eq!(
        all_optional_fail
            .upload(request(Box::pin(&b"all fail"[..])))
            .await
            .unwrap_err(),
        UploadError::TooLarge
    );

    // Reject duplicate target names and invalid target names (>32 chars or bad chars).
    assert_eq!(
        Mirror::new(
            vec![
                Target::required("dup", primary.clone()),
                Target::required("dup", primary.clone()),
            ],
            None,
        )
        .err(),
        Some(UploadError::InvalidConfiguration)
    );
    assert_eq!(
        Mirror::new(vec![Target::required("bad.name", primary)], None).err(),
        Some(UploadError::InvalidConfiguration)
    );
}

fn request(stream: FileStream) -> Upload {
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

async fn disk(path: &Path) -> Filesystem {
    Filesystem::open(path, NonZeroU64::new(1024 * 1024).unwrap())
        .await
        .unwrap()
}

async fn read(provider: &dyn UploadProvider, id: &str) -> Vec<u8> {
    let mut input = provider.get_file(id).await.unwrap().unwrap();
    let mut bytes = Vec::new();
    input.read_to_end(&mut bytes).await.unwrap();
    bytes
}

fn files(provider: &Filesystem) -> usize {
    fs::read_dir(provider.upload_path())
        .unwrap()
        .filter(|entry| {
            !entry
                .as_ref()
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with('.')
        })
        .count()
}

#[derive(Default)]
struct Failing {
    wait_for: Option<Arc<Notify>>,
    fail_reads_and_deletes: bool,
}

#[async_trait]
impl UploadProvider for Failing {
    async fn upload(&self, mut source: Upload) -> Result<UploadedFile, UploadError> {
        if let Some(wait_for) = &self.wait_for {
            io::copy(&mut source.stream, &mut io::sink())
                .await
                .map_err(|_| UploadError::Unavailable)?;
            tokio::time::timeout(Duration::from_secs(2), wait_for.notified())
                .await
                .map_err(|_| UploadError::Unavailable)?;
        }
        Err(UploadError::TooLarge)
    }
    async fn get_file(&self, _id: &str) -> Result<Option<FileStream>, UploadError> {
        if self.fail_reads_and_deletes {
            Err(UploadError::Unavailable)
        } else {
            Ok(None)
        }
    }
    async fn delete_file(&self, _id: &str) -> Result<(), UploadError> {
        if self.fail_reads_and_deletes {
            Err(UploadError::Unavailable)
        } else {
            Ok(())
        }
    }
    async fn ping(&self) -> Result<(), UploadError> {
        Ok(())
    }
}

struct Observed {
    target: Arc<Filesystem>,
    done: Arc<Notify>,
}

#[async_trait]
impl UploadProvider for Observed {
    async fn upload(&self, source: Upload) -> Result<UploadedFile, UploadError> {
        let outcome = self.target.upload(source).await;
        self.done.notify_one();
        outcome
    }
    async fn get_file(&self, id: &str) -> Result<Option<FileStream>, UploadError> {
        self.target.get_file(id).await
    }
    async fn delete_file(&self, id: &str) -> Result<(), UploadError> {
        self.target.delete_file(id).await
    }
    async fn ping(&self) -> Result<(), UploadError> {
        self.target.ping().await
    }
}

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("rust-upload-mirror-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
