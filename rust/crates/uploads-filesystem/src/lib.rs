//! Filesystem storage for staged, bounded, cancellable uploads.

use std::{
    fmt,
    io::ErrorKind,
    num::NonZeroU64,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::{
    bond::Registry,
    process_lifecycle::{Check, LifecycleClient, PROCESS_LIFECYCLE, Unregister},
    uploads::{FileStream, Upload, UploadError, UploadProvider, UploadedFile, is_active_type},
};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncWriteExt},
};
use uuid::Uuid;

#[derive(Clone)]
pub struct Filesystem {
    root: PathBuf,
    max_bytes: NonZeroU64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum FileStreamError {
    InvalidId,
    MissingFile,
    Storage(UploadError),
}

impl fmt::Display for FileStreamError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidId => formatter.write_str("Invalid file ID"),
            Self::MissingFile => formatter.write_str("No stored file has that ID"),
            Self::Storage(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for FileStreamError {}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum FileDeleteError {
    MissingFile,
    Storage(UploadError),
}

impl fmt::Display for FileDeleteError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingFile => formatter.write_str("No stored file has that ID"),
            Self::Storage(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for FileDeleteError {}

impl Filesystem {
    pub async fn open(root: impl AsRef<Path>, max_bytes: NonZeroU64) -> Result<Self, UploadError> {
        let root = root.as_ref();
        let newly_created = match fs::metadata(root).await {
            Ok(data) if data.is_dir() => false,
            Ok(_) => return Err(UploadError::InvalidConfiguration),
            Err(error) if error.kind() == ErrorKind::NotFound => {
                fs::create_dir_all(root)
                    .await
                    .map_err(|_| UploadError::InvalidConfiguration)?;
                true
            }
            Err(_) => return Err(UploadError::InvalidConfiguration),
        };
        let root = fs::canonicalize(root)
            .await
            .map_err(|_| UploadError::InvalidConfiguration)?;
        if newly_created {
            match new_file(&root.join(".gitignore")).await {
                Ok(mut ignore) => {
                    ignore
                        .write_all(b"*\n")
                        .await
                        .map_err(|_| UploadError::InvalidConfiguration)?;
                    ignore
                        .flush()
                        .await
                        .map_err(|_| UploadError::InvalidConfiguration)?;
                }
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                Err(_) => return Err(UploadError::InvalidConfiguration),
            }
        }
        Ok(Self { root, max_bytes })
    }

    pub async fn from_env(max_bytes: NonZeroU64) -> Result<Self, UploadError> {
        let root = std::env::var_os("FILE_UPLOAD_PATH")
            .filter(|path| !path.is_empty())
            .map_or_else(|| PathBuf::from("uploads"), PathBuf::from);
        Self::open(root, max_bytes).await
    }

    pub fn upload_path(&self) -> &Path {
        &self.root
    }

    pub async fn size(&self, id: &str) -> Result<Option<u64>, UploadError> {
        let Some(path) = self.path(id) else {
            return Ok(None);
        };
        Ok(regular_entry(&path).await?.map(|entry| entry.len()))
    }

    /// Open a stored file and distinguish an invalid identifier from an absent file.
    pub async fn get_file_stream(&self, id: &str) -> Result<FileStream, FileStreamError> {
        let path = self.path(id).ok_or(FileStreamError::InvalidId)?;
        open_file(path)
            .await
            .map_err(FileStreamError::Storage)?
            .ok_or(FileStreamError::MissingFile)
    }

    /// Remove a stored file and report a missing canonical ID.
    /// Invalid IDs, directories, and symlinks are ignored.
    pub async fn delete_file_strict(&self, id: &str) -> Result<(), FileDeleteError> {
        let Some(path) = self.path(id) else {
            return Ok(());
        };
        let entry = stored_entry(&path)
            .await
            .map_err(FileDeleteError::Storage)?
            .ok_or(FileDeleteError::MissingFile)?;
        if !entry.is_file() {
            return Ok(());
        }
        match fs::remove_file(path).await {
            Ok(()) => Ok(()),
            Err(error) if missing(&error) => Err(FileDeleteError::MissingFile),
            Err(_) => Err(FileDeleteError::Storage(UploadError::Unavailable)),
        }
    }

    /// Attaches the optional non-critical storage readiness check to the app's lifecycle.
    pub fn register_readiness(&self, registry: &Registry) -> Option<Unregister> {
        registry.get(PROCESS_LIFECYCLE)?;
        Some(self.register_lifecycle(registry))
    }

    /// Register storage readiness even when the application bonds its lifecycle provider later.
    pub fn register_lifecycle(&self, registry: &Registry) -> Unregister {
        let storage = self.clone();
        LifecycleClient::new(registry).register_readiness_check(Check {
            name: "storage".into(),
            timeout: Some(Duration::from_secs(1)),
            critical: false,
            run: Arc::new(move || {
                let storage = storage.clone();
                Box::pin(async move { storage.ping().await.is_ok().into() })
            }),
        })
    }

    fn path(&self, id: &str) -> Option<PathBuf> {
        if id.len() != 36 || !Uuid::parse_str(id).is_ok_and(|value| value.to_string() == id) {
            return None;
        }
        Some(self.root.join(id))
    }
}

#[async_trait]
impl UploadProvider for Filesystem {
    async fn upload(&self, upload: Upload) -> Result<UploadedFile, UploadError> {
        if !upload.allow_active_types && is_active_type(&upload.mime_type) {
            return Err(UploadError::RefusedType);
        }
        if upload.cancel.is_cancelled() {
            return Err(UploadError::Aborted);
        }
        let id = Uuid::new_v4().to_string();
        let (file, mut stage) = Staged::open(self.root.join(format!(".rust-upload-{id}"))).await?;
        let size =
            match write_upload(file, upload.stream, self.max_bytes.get(), &upload.cancel).await {
                Ok(size) => size,
                Err(error) => {
                    stage.cleanup().await?;
                    return Err(error);
                }
            };
        if upload.cancel.is_cancelled() {
            stage.cleanup().await?;
            return Err(UploadError::Aborted);
        }
        stage.publish(self.root.join(&id), &upload.cancel).await?;
        Ok(UploadedFile {
            id,
            fieldname: upload.fieldname,
            filename: truncate(upload.filename.as_deref().unwrap_or_default(), 1023),
            encoding: truncate(&upload.encoding, 1023),
            mimetype: truncate(&upload.mime_type, 255),
            size,
            uploaded: true,
            location: None,
        })
    }

    async fn get_file(&self, id: &str) -> Result<Option<FileStream>, UploadError> {
        let Some(path) = self.path(id) else {
            return Ok(None);
        };
        open_file(path).await
    }

    async fn delete_file(&self, id: &str) -> Result<(), UploadError> {
        match self.delete_file_strict(id).await {
            Ok(()) | Err(FileDeleteError::MissingFile) => Ok(()),
            Err(FileDeleteError::Storage(error)) => Err(error),
        }
    }

    async fn ping(&self) -> Result<(), UploadError> {
        let (file, mut stage) = Staged::open(
            self.root
                .join(format!(".rust-upload-probe-{}", Uuid::new_v4())),
        )
        .await?;
        drop(file);
        stage.cleanup().await
    }

    async fn head_exists(&self, id: &str) -> Result<Option<bool>, UploadError> {
        Ok(Some(self.size(id).await?.is_some()))
    }
}

async fn open_file(path: PathBuf) -> Result<Option<FileStream>, UploadError> {
    if regular_entry(&path).await?.is_none() {
        return Ok(None);
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    match options.open(path).await {
        Ok(file)
            if file
                .metadata()
                .await
                .map_err(|_| UploadError::Unavailable)?
                .is_file() =>
        {
            Ok(Some(Box::pin(file)))
        }
        Ok(_) => Ok(None),
        #[cfg(unix)]
        Err(error) if error.raw_os_error() == Some(libc::ELOOP) => Ok(None),
        Err(error) if missing(&error) => Ok(None),
        Err(_) => Err(UploadError::Unavailable),
    }
}

async fn write_upload(
    mut output: fs::File,
    input: FileStream,
    max: u64,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<u64, UploadError> {
    let write = async {
        let size = tokio::io::copy(&mut input.take(max.saturating_add(1)), &mut output)
            .await
            .map_err(|_| UploadError::Unavailable)?;
        if size > max {
            return Err(UploadError::TooLarge);
        }
        output.flush().await.map_err(|_| UploadError::Unavailable)?;
        output
            .sync_data()
            .await
            .map_err(|_| UploadError::Unavailable)?;
        Ok(size)
    };
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(UploadError::Aborted),
        result = write => result,
    }
}

async fn new_file(path: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    options.open(path).await
}

struct Staged {
    path: PathBuf,
    owned: bool,
}

impl Staged {
    async fn open(path: PathBuf) -> Result<(fs::File, Self), UploadError> {
        tokio::task::spawn_blocking(move || {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let file = options.open(&path).map_err(|_| UploadError::Unavailable)?;
            Ok((fs::File::from_std(file), Self { path, owned: true }))
        })
        .await
        .map_err(|_| UploadError::Unavailable)?
    }

    async fn publish(
        self,
        target: PathBuf,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> Result<(), UploadError> {
        let (mut stage, renamed) = tokio::task::spawn_blocking(move || {
            let mut stage = self;
            let renamed = std::fs::rename(&stage.path, &target).is_ok();
            if renamed {
                stage.path = target;
            }
            (stage, renamed)
        })
        .await
        .map_err(|_| UploadError::Unavailable)?;
        if cancel.is_cancelled() {
            stage.cleanup().await?;
            return Err(UploadError::Aborted);
        }
        if !renamed {
            stage.cleanup().await?;
            return Err(UploadError::Unavailable);
        }
        stage.owned = false;
        Ok(())
    }

    async fn cleanup(&mut self) -> Result<(), UploadError> {
        match fs::remove_file(&self.path).await {
            Ok(()) => {}
            Err(error) if missing(&error) => {}
            Err(_) => return Err(UploadError::CleanupFailed),
        }
        self.owned = false;
        Ok(())
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        if !self.owned {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let path = self.path.clone();
        runtime.spawn_blocking(move || {
            let _ = std::fs::remove_file(path);
        });
    }
}

async fn regular_entry(path: &Path) -> Result<Option<std::fs::Metadata>, UploadError> {
    Ok(stored_entry(path).await?.filter(std::fs::Metadata::is_file))
}

async fn stored_entry(path: &Path) -> Result<Option<std::fs::Metadata>, UploadError> {
    match fs::symlink_metadata(path).await {
        Ok(data) => Ok(Some(data)),
        Err(error) if missing(&error) => Ok(None),
        Err(_) => Err(UploadError::Unavailable),
    }
}

fn missing(error: &std::io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

fn truncate(text: &str, limit: usize) -> String {
    let units: Vec<_> = text.encode_utf16().take(limit).collect();
    String::from_utf16_lossy(&units)
}
