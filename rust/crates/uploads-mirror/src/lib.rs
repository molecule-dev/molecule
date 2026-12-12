//! A streaming upload provider that keeps one copy per configured storage target.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{StreamExt, future::join_all, stream::FuturesUnordered};
use molecule_api::{
    analytics::{BondFailure, BondFailures},
    uploads::{FileStream, Upload, UploadError, UploadProvider, UploadedFile, is_active_type},
};
use serde::{Serialize, Serializer};
use tokio::io::{self, AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio_util::sync::CancellationToken;

pub const MIRROR_ID_PREFIX: &str = "mir1.";
const BOND: &str = "uploads-mirror";
const MAX_ID_BYTES: usize = 64 * 1024;
const BUFFER_SIZE: usize = 16 * 1024;

pub struct Target {
    pub name: String,
    pub provider: Arc<dyn UploadProvider>,
    pub required: bool,
}

impl Target {
    pub fn required(name: impl Into<String>, provider: Arc<dyn UploadProvider>) -> Self {
        Self {
            name: name.into(),
            provider,
            required: true,
        }
    }

    /// Construct an optional mirror target whose failure does not fail the overall operation.
    pub fn optional(name: impl Into<String>, provider: Arc<dyn UploadProvider>) -> Self {
        Self {
            name: name.into(),
            provider,
            required: false,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Operation {
    Upload,
    Get,
    Delete,
    Abort,
    Head,
    Ping,
}

impl Operation {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Upload => "upload",
            Self::Get => "get",
            Self::Delete => "delete",
            Self::Abort => "abort",
            Self::Head => "head",
            Self::Ping => "ping",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TargetFailure {
    pub target: String,
    pub operation: Operation,
    pub error: UploadError,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct MirrorCopy {
    pub target: String,
    pub id: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Presence {
    Present,
    Missing,
    Unknown,
}

impl Serialize for Presence {
    fn serialize<S: Serializer>(&self, output: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Present => output.serialize_bool(true),
            Self::Missing => output.serialize_bool(false),
            Self::Unknown => output.serialize_str("unknown"),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Location {
    #[serde(flatten)]
    pub copy: MirrorCopy,
    pub present: Presence,
}

pub type TargetReporter = Arc<dyn Fn(TargetFailure) + Send + Sync>;

pub struct Mirror {
    targets: Vec<Target>,
    indexes: HashMap<String, usize>,
    report: Option<TargetReporter>,
    failures: Option<Arc<BondFailures>>,
}

impl Mirror {
    pub fn new(targets: Vec<Target>, report: Option<TargetReporter>) -> Result<Self, UploadError> {
        if targets.is_empty() {
            return Err(UploadError::InvalidConfiguration);
        }
        let mut indexes = HashMap::with_capacity(targets.len());
        for (index, target) in targets.iter().enumerate() {
            if !valid_name(&target.name) || indexes.insert(target.name.clone(), index).is_some() {
                return Err(UploadError::InvalidConfiguration);
            }
        }
        Ok(Self {
            targets,
            indexes,
            report,
            failures: None,
        })
    }

    /// Report per-target operational failures to the application's bounded analytics reporter.
    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }

    /// Decode a mirror id into its stored copies, or `None` for raw/malformed ids.
    pub fn parse_id(&self, id: &str) -> Option<Vec<MirrorCopy>> {
        decode_id(id)
    }

    /// Return whether `id` is a well-formed mirror id.
    pub fn is_mirror_id(&self, id: &str) -> bool {
        is_mirror_id(id)
    }

    pub fn targets(&self) -> impl Iterator<Item = (&str, bool)> {
        self.targets
            .iter()
            .map(|target| (target.name.as_str(), target.required))
    }

    pub async fn locate(&self, id: &str) -> Vec<Location> {
        join_all(self.copies(id).into_iter().map(|copy| async move {
            let present = match self.target(&copy.target) {
                Some(target) => match target.provider.head_exists(&copy.id).await {
                    Ok(Some(true)) => Presence::Present,
                    Ok(Some(false)) => Presence::Missing,
                    Ok(None) => Presence::Unknown,
                    Err(error) => {
                        self.report(&copy.target, Operation::Head, &error);
                        Presence::Unknown
                    }
                },
                None => Presence::Unknown,
            };
            Location { copy, present }
        }))
        .await
    }

    pub async fn abort_stored(&self, id: &str) -> Result<(), UploadError> {
        self.remove_copies(id, Operation::Abort).await
    }

    fn target(&self, name: &str) -> Option<&Target> {
        self.indexes.get(name).map(|index| &self.targets[*index])
    }

    fn copies(&self, id: &str) -> Vec<MirrorCopy> {
        decode_id(id).unwrap_or_else(|| {
            self.targets
                .iter()
                .map(|target| MirrorCopy {
                    target: target.name.clone(),
                    id: id.to_owned(),
                })
                .collect()
        })
    }

    fn in_preference_order(&self, id: &str) -> Vec<MirrorCopy> {
        let mut copies = self.copies(id);
        copies.sort_by_key(|copy| {
            self.indexes
                .get(&copy.target)
                .copied()
                .unwrap_or(usize::MAX)
        });
        copies
    }

    fn report(&self, target: &str, operation: Operation, error: &UploadError) {
        report(&self.report, &self.failures, target, operation, error);
    }

    async fn remove_copies(&self, id: &str, operation: Operation) -> Result<(), UploadError> {
        let outcomes = join_all(
            self.in_preference_order(id)
                .into_iter()
                .map(|copy| async move {
                    let target = self.target(&copy.target);
                    let result = match target {
                        Some(target) => target.provider.delete_file(&copy.id).await,
                        None => Err(UploadError::InvalidConfiguration),
                    };
                    if let Err(error) = &result {
                        self.report(&copy.target, operation, error);
                    }
                    (target.is_none_or(|target| target.required), result)
                }),
        )
        .await;
        outcomes
            .into_iter()
            .find_map(|(required, result)| required.then_some(result.err()).flatten())
            .map_or(Ok(()), Err)
    }
}

#[async_trait]
impl UploadProvider for Mirror {
    async fn upload(&self, mut upload: Upload) -> Result<UploadedFile, UploadError> {
        if !upload.allow_active_types && is_active_type(&upload.mime_type) {
            return Err(UploadError::RefusedType);
        }
        if upload.cancel.is_cancelled() {
            return Err(UploadError::Aborted);
        }
        let cancel = upload.cancel.child_token();
        let ended = AtomicBool::new(false);
        let mut branches = Vec::with_capacity(self.targets.len());
        let mut uploads = FuturesUnordered::new();
        for (index, target) in self.targets.iter().enumerate() {
            let (writer, reader) = io::duplex(BUFFER_SIZE);
            branches.push(Some(writer));
            let branch = Upload {
                stream: Box::pin(reader),
                fieldname: upload.fieldname.clone(),
                filename: upload.filename.clone(),
                encoding: upload.encoding.clone(),
                mime_type: upload.mime_type.clone(),
                allow_active_types: upload.allow_active_types,
                cancel: cancel.clone(),
            };
            uploads.push(async move { (index, target.provider.upload(branch).await) });
        }
        let pump = fan_out(&mut upload.stream, branches, &cancel, &ended);
        let collect = async {
            let mut answers = Vec::with_capacity(self.targets.len());
            let mut completed = Rollback::new(self.report.clone(), self.failures.clone());
            while let Some((index, reply)) = uploads.next().await {
                let target = &self.targets[index];
                let outcome = reply.and_then(|file| {
                    if file.uploaded && !file.id.is_empty() {
                        Ok(file)
                    } else {
                        Err(UploadError::Unavailable)
                    }
                });
                match outcome {
                    Ok(file) => completed.add(index, target, file),
                    Err(error) => {
                        if !upload.cancel.is_cancelled() {
                            self.report(&target.name, Operation::Upload, &error);
                        }
                        answers.push((index, error));
                        if target.required {
                            cancel.cancel();
                        }
                    }
                }
            }
            if !ended.load(Ordering::Acquire) {
                cancel.cancel();
            }
            (completed, answers)
        };
        let (transferred, (mut completed, failures)) = tokio::join!(pump, collect);
        let required_error = failures
            .iter()
            .filter(|(index, _)| self.targets[*index].required)
            .min_by_key(|(index, error)| (*error == UploadError::Aborted, *index))
            .map(|(_, error)| error);
        let reported_error = || {
            required_error
                .or_else(|| failures.first().map(|(_, error)| error))
                .cloned()
        };
        let failure = match transferred {
            _ if upload.cancel.is_cancelled() => Some(UploadError::Aborted),
            Err(PumpFailure::Cancelled) => reported_error().or(Some(UploadError::Aborted)),
            Err(PumpFailure::NoTargets) => reported_error().or(Some(UploadError::Unavailable)),
            Err(PumpFailure::Source) => Some(UploadError::Unavailable),
            Err(PumpFailure::Limit) => Some(UploadError::TooLarge),
            Ok(_) if completed.files.is_empty() => {
                reported_error().or(Some(UploadError::Unavailable))
            }
            Ok(_) => required_error.cloned(),
        };
        if let Some(error) = failure {
            completed.release().await?;
            return Err(error);
        }
        let size = completed
            .files
            .iter()
            .map(|copy| copy.file.size)
            .fold(transferred.unwrap_or_default(), u64::max);
        completed.files.sort_by_key(|copy| copy.index);
        let copies: Vec<_> = completed
            .files
            .iter()
            .map(|copy| MirrorCopy {
                target: copy.name.clone(),
                id: copy.file.id.clone(),
            })
            .collect();
        let Some(id) = encode_id(&copies) else {
            completed.release().await?;
            return Err(UploadError::Unavailable);
        };
        completed.files.clear();
        Ok(UploadedFile {
            id,
            fieldname: upload.fieldname,
            filename: upload.filename.unwrap_or_default(),
            encoding: upload.encoding,
            mimetype: upload.mime_type,
            size,
            uploaded: true,
            location: None,
        })
    }

    async fn get_file(&self, id: &str) -> Result<Option<FileStream>, UploadError> {
        let mut first = None;
        for copy in self.in_preference_order(id) {
            let result = match self.target(&copy.target) {
                Some(target) => target.provider.get_file(&copy.id).await,
                None => Err(UploadError::InvalidConfiguration),
            };
            match result {
                Ok(Some(file)) => return Ok(Some(file)),
                Ok(None) => {}
                Err(error) => {
                    self.report(&copy.target, Operation::Get, &error);
                    first.get_or_insert(error);
                }
            }
        }
        first.map_or(Ok(None), Err)
    }

    async fn delete_file(&self, id: &str) -> Result<(), UploadError> {
        self.remove_copies(id, Operation::Delete).await
    }

    async fn head_exists(&self, id: &str) -> Result<Option<bool>, UploadError> {
        let copies = self.locate(id).await;
        if copies.iter().any(|copy| copy.present == Presence::Present) {
            return Ok(Some(true));
        }
        if copies.iter().any(|copy| copy.present == Presence::Unknown) {
            return Ok(None);
        }
        Ok(Some(false))
    }

    async fn ping(&self) -> Result<(), UploadError> {
        let results = join_all(self.targets.iter().map(|target| async {
            let result = target.provider.ping().await;
            if let Err(error) = &result {
                self.report(&target.name, Operation::Ping, error);
            }
            (target.required, result)
        }))
        .await;
        results
            .into_iter()
            .find_map(|(required, result)| required.then_some(result.err()).flatten())
            .map_or(Ok(()), Err)
    }

    async fn close(&self) -> Result<(), UploadError> {
        let results = join_all(self.targets.iter().map(|target| async {
            let result = target.provider.close().await;
            (target.required, result)
        }))
        .await;
        results
            .into_iter()
            .find_map(|(required, result)| required.then_some(result.err()).flatten())
            .map_or(Ok(()), Err)
    }
}

#[derive(Clone, Copy)]
enum PumpFailure {
    Cancelled,
    NoTargets,
    Source,
    Limit,
}

async fn fan_out(
    source: &mut FileStream,
    mut branches: Vec<Option<DuplexStream>>,
    cancel: &CancellationToken,
    ended: &AtomicBool,
) -> Result<u64, PumpFailure> {
    let copy = async {
        let mut buffer = [0u8; BUFFER_SIZE];
        let mut size = 0u64;
        loop {
            let count = source
                .read(&mut buffer)
                .await
                .map_err(|_| PumpFailure::Source)?;
            if count == 0 {
                ended.store(true, Ordering::Release);
                return Ok(size);
            }
            for branch in &mut branches {
                let Some(writer) = branch else { continue };
                if writer.write_all(&buffer[..count]).await.is_err() {
                    *branch = None;
                }
            }
            if branches.iter().all(Option::is_none) {
                return Err(PumpFailure::NoTargets);
            }
            size = size.checked_add(count as u64).ok_or(PumpFailure::Limit)?;
        }
    };
    let result = tokio::select! {
        biased;
        () = cancel.cancelled() => Err(PumpFailure::Cancelled),
        result = copy => result,
    };
    if result.is_err() {
        cancel.cancel();
    }
    result
}

struct Completed {
    index: usize,
    name: String,
    provider: Arc<dyn UploadProvider>,
    file: UploadedFile,
}

struct Rollback {
    files: Vec<Completed>,
    notify: Option<TargetReporter>,
    failures: Option<Arc<BondFailures>>,
}

impl Rollback {
    fn new(notify: Option<TargetReporter>, failures: Option<Arc<BondFailures>>) -> Self {
        Self {
            files: Vec::new(),
            notify,
            failures,
        }
    }

    fn add(&mut self, index: usize, target: &Target, file: UploadedFile) {
        self.files.push(Completed {
            index,
            name: target.name.clone(),
            provider: target.provider.clone(),
            file,
        });
    }

    async fn release(&mut self) -> Result<(), UploadError> {
        let removed = join_all(
            self.files
                .iter()
                .map(|copy| undo(copy, &self.notify, &self.failures)),
        )
        .await;
        self.files.clear();
        if removed.into_iter().any(|result| result.is_err()) {
            return Err(UploadError::CleanupFailed);
        }
        Ok(())
    }
}

impl Drop for Rollback {
    fn drop(&mut self) {
        if self.files.is_empty() {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let files = std::mem::take(&mut self.files);
        let notify = self.notify.clone();
        let failures = self.failures.clone();
        runtime.spawn(async move {
            let _ = join_all(files.iter().map(|copy| undo(copy, &notify, &failures))).await;
        });
    }
}

async fn undo(
    copy: &Completed,
    notify: &Option<TargetReporter>,
    failures: &Option<Arc<BondFailures>>,
) -> Result<(), UploadError> {
    let result = copy.provider.delete_file(&copy.file.id).await;
    if let Err(error) = &result {
        report(notify, failures, &copy.name, Operation::Delete, error);
    }
    result
}

fn report(
    notify: &Option<TargetReporter>,
    failures: &Option<Arc<BondFailures>>,
    target: &str,
    operation: Operation,
    error: &UploadError,
) {
    if let Some(failures) = failures {
        let error_name = match error {
            UploadError::InvalidConfiguration => "UploadConfigurationError",
            UploadError::RefusedType | UploadError::Refused(_) => "UploadRefusedError",
            UploadError::TooLarge => "UploadTooLargeError",
            UploadError::Aborted => "UploadAbortedError",
            UploadError::CleanupFailed => "UploadCleanupError",
            UploadError::EncryptionUnavailable
            | UploadError::InvalidEncryptionContext
            | UploadError::EncryptionContextMismatch => "UploadEncryptionError",
            UploadError::Unavailable => "UploadUnavailableError",
        };
        failures.track(BondFailure {
            bond: BOND,
            operation: operation.as_str(),
            error_name,
            message: Some("Mirrored upload target operation failed"),
            detail: None,
        });
    }
    if let Some(notify) = notify {
        let event = TargetFailure {
            target: target.to_owned(),
            operation,
            error: error.clone(),
        };
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| notify(event)));
    }
}

/// Return whether `id` is a well-formed mirror id.
pub fn is_mirror_id(id: &str) -> bool {
    decode_id(id).is_some()
}

pub fn encode_id(copies: &[MirrorCopy]) -> Option<String> {
    if !valid_copies(copies) {
        return None;
    }
    let keys: Vec<_> = copies.iter().map(|copy| [&copy.target, &copy.id]).collect();
    let data = serde_json::to_vec(&keys).ok()?;
    let id = format!("{MIRROR_ID_PREFIX}{}", URL_SAFE_NO_PAD.encode(data));
    (id.len() <= MAX_ID_BYTES).then_some(id)
}

pub fn decode_id(id: &str) -> Option<Vec<MirrorCopy>> {
    if id.len() > MAX_ID_BYTES {
        return None;
    }
    let body = id.strip_prefix(MIRROR_ID_PREFIX)?;
    let data = URL_SAFE_NO_PAD.decode(body).ok()?;
    let keys: Vec<[String; 2]> = serde_json::from_slice(&data).ok()?;
    let copies: Vec<_> = keys
        .into_iter()
        .map(|[target, id]| MirrorCopy { target, id })
        .collect();
    valid_copies(&copies).then_some(copies)
}

fn valid_copies(copies: &[MirrorCopy]) -> bool {
    let mut seen = HashSet::new();
    !copies.is_empty()
        && copies.iter().all(|copy| {
            valid_name(&copy.target) && !copy.id.is_empty() && seen.insert(&copy.target)
        })
}

fn valid_name(name: &str) -> bool {
    (1..=32).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}
