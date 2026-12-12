//! Encrypts upload streams and binds ciphertext to a caller-verifiable context.

use std::{
    future::Future,
    io,
    pin::Pin,
    sync::{Arc, Weak},
    task::{Context, Poll},
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use molecule_api::{
    analytics::{BondFailure, BondFailures},
    bond::Registry,
    encryption::{
        ENCRYPTION, ENCRYPTION_STREAM_ERROR_NAME, EncryptionProvider, StreamError, StreamOptions,
    },
    uploads::{FileStream, Upload, UploadError, UploadProvider, UploadedFile, is_active_type},
};
use tokio::{
    io::{AsyncRead, DuplexStream, ReadBuf},
    sync::oneshot,
};
use tokio_util::sync::CancellationToken;

pub const ENCRYPTED_ID_PREFIX: &str = "enc1.";
const MAX_ID_BYTES: usize = 64 * 1024;
const PIPE_BYTES: usize = 16 * 1024;

pub struct ContextInput<'a> {
    pub fieldname: &'a str,
    pub filename: &'a str,
    pub mime_type: &'a str,
}

pub type FileContext = Arc<dyn Fn(ContextInput<'_>) -> String + Send + Sync>;

#[derive(Default)]
pub struct Config {
    pub encryption: Option<Arc<dyn EncryptionProvider>>,
    /// Generates the public context recorded in the returned id. Supply metadata only.
    pub context: Option<FileContext>,
    pub chunk_bytes: Option<usize>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EncryptedId {
    pub context: String,
    pub inner_id: String,
}

pub struct Encrypted {
    inner: Arc<dyn UploadProvider>,
    registry: Weak<Registry>,
    config: Config,
    failures: Arc<BondFailures>,
}

impl Encrypted {
    pub fn new(inner: Arc<dyn UploadProvider>, registry: &Arc<Registry>, config: Config) -> Self {
        Self {
            inner,
            registry: Arc::downgrade(registry),
            config,
            failures: Arc::new(BondFailures::attached(registry)),
        }
    }

    pub fn inner(&self) -> &Arc<dyn UploadProvider> {
        &self.inner
    }

    pub async fn get_file_for(
        &self,
        id: &str,
        expected: Option<&str>,
    ) -> Result<Option<FileStream>, UploadError> {
        let Some(parsed) = parse_id(id) else {
            return self.inner.get_file(id).await;
        };
        if expected.is_some_and(|expected| expected != parsed.context) {
            return Err(UploadError::EncryptionContextMismatch);
        }
        let encryption = self.encryption()?;
        let Some(mut stream) = self.inner.get_file(&parsed.inner_id).await? else {
            return Ok(None);
        };
        let (mut output, input) = tokio::io::duplex(PIPE_BYTES);
        let (signal, finished) = oneshot::channel();
        let cancel = CancellationToken::new();
        let abandoned = cancel.clone();
        let failures = self.failures.clone();
        tokio::spawn(async move {
            let provider = encryption
                .stream()
                .expect("stream support checked before reading");
            let result = tokio::select! {
                biased;
                () = abandoned.cancelled() => return,
                result = provider.decrypt_stream(&mut stream, &mut output, Some(&parsed.context)) => result,
            };
            if let Err(error) = result {
                track_failure(
                    &failures,
                    "decrypt",
                    ENCRYPTION_STREAM_ERROR_NAME,
                    Some(error.code()),
                );
            }
            let _ = signal.send(result);
        });
        Ok(Some(Box::pin(Plaintext {
            input,
            finished,
            cancel,
            done: false,
        })))
    }

    fn encryption(&self) -> Result<Arc<dyn EncryptionProvider>, UploadError> {
        self.config
            .encryption
            .clone()
            .or_else(|| {
                self.registry
                    .upgrade()
                    .and_then(|registry| registry.get(ENCRYPTION))
            })
            .filter(|provider| provider.stream().is_some())
            .ok_or(UploadError::EncryptionUnavailable)
    }

    fn context(&self, upload: &Upload) -> Result<String, UploadError> {
        let context = self.config.context.as_ref().map_or_else(
            || upload.fieldname.clone(),
            |context| {
                context(ContextInput {
                    fieldname: &upload.fieldname,
                    filename: upload.filename.as_deref().unwrap_or_default(),
                    mime_type: &upload.mime_type,
                })
            },
        );
        if context.is_empty() || context.len() > MAX_ID_BYTES / 2 {
            return Err(UploadError::InvalidEncryptionContext);
        }
        Ok(context)
    }
}

#[async_trait]
impl UploadProvider for Encrypted {
    async fn upload(&self, mut upload: Upload) -> Result<UploadedFile, UploadError> {
        if !upload.allow_active_types && is_active_type(&upload.mime_type) {
            return Err(UploadError::RefusedType);
        }
        if upload.cancel.is_cancelled() {
            return Err(UploadError::Aborted);
        }
        let encryption = self.encryption().inspect_err(|_| {
            track_failure(&self.failures, "upload", "EncryptionUnavailableError", None);
        })?;
        let context = self.context(&upload).inspect_err(|_| {
            track_failure(
                &self.failures,
                "upload",
                "InvalidEncryptionContextError",
                None,
            );
        })?;
        let provider = encryption
            .stream()
            .expect("stream support checked before upload");
        let (mut output, input) = tokio::io::duplex(PIPE_BYTES);
        let cancel = upload.cancel.child_token();
        let stored = Upload {
            stream: Box::pin(input),
            fieldname: upload.fieldname.clone(),
            filename: upload.filename.clone(),
            encoding: upload.encoding.clone(),
            mime_type: upload.mime_type.clone(),
            allow_active_types: upload.allow_active_types,
            cancel: cancel.clone(),
        };
        let encrypt = async {
            let result = tokio::select! {
                biased;
                () = cancel.cancelled() => Err(UploadError::Aborted),
                result = provider.encrypt_stream(&mut upload.stream, &mut output, StreamOptions {
                    context: Some(&context), chunk_bytes: self.config.chunk_bytes,
                }) => result.map_err(|error| {
                    track_failure(&self.failures, "encrypt", ENCRYPTION_STREAM_ERROR_NAME, Some(error.code()));
                    UploadError::Unavailable
                }),
            };
            if result.is_err() {
                cancel.cancel();
            }
            drop(output);
            result
        };
        let persist = async {
            let result = self.inner.upload(stored).await;
            if result.is_err() {
                cancel.cancel();
            }
            result.map(|file| PendingObject {
                provider: self.inner.clone(),
                file: Some(file),
            })
        };
        let (encrypted, stored) = tokio::join!(encrypt, persist);
        let mut object = match stored {
            Ok(object) => object,
            Err(_) if upload.cancel.is_cancelled() => return Err(UploadError::Aborted),
            Err(UploadError::Aborted) => {
                return Err(encrypted.err().unwrap_or(UploadError::Aborted));
            }
            Err(error) => return Err(error),
        };
        if upload.cancel.is_cancelled() {
            object.cleanup().await?;
            return Err(UploadError::Aborted);
        }
        if let Err(error) = encrypted {
            object.cleanup().await?;
            return Err(error);
        }
        let Some(id) = object
            .file
            .as_ref()
            .filter(|file| file.uploaded)
            .and_then(|file| encode_id(&context, &file.id))
        else {
            object.cleanup().await?;
            return Err(UploadError::Unavailable);
        };
        let file = object
            .file
            .take()
            .expect("stored object retained before commit");
        Ok(UploadedFile {
            id,
            fieldname: upload.fieldname,
            filename: upload.filename.unwrap_or_default(),
            encoding: upload.encoding,
            mimetype: upload.mime_type,
            ..file
        })
    }

    async fn get_file(&self, id: &str) -> Result<Option<FileStream>, UploadError> {
        self.get_file_for(id, None).await
    }

    async fn delete_file(&self, id: &str) -> Result<(), UploadError> {
        let parsed = parse_id(id);
        self.inner
            .delete_file(
                parsed
                    .as_ref()
                    .map_or(id, |parsed| parsed.inner_id.as_str()),
            )
            .await
    }

    async fn head_exists(&self, id: &str) -> Result<Option<bool>, UploadError> {
        let parsed = parse_id(id);
        self.inner
            .head_exists(
                parsed
                    .as_ref()
                    .map_or(id, |parsed| parsed.inner_id.as_str()),
            )
            .await
    }

    async fn ping(&self) -> Result<(), UploadError> {
        self.inner.ping().await
    }
}

fn track_failure(
    failures: &BondFailures,
    operation: &'static str,
    error_name: &'static str,
    detail: Option<&'static str>,
) {
    failures.track(BondFailure {
        bond: "uploads-encrypted",
        operation,
        error_name,
        detail,
        message: None,
    });
}

pub fn encode_id(context: &str, inner_id: &str) -> Option<String> {
    if context.is_empty()
        || inner_id.is_empty()
        || context.len() > MAX_ID_BYTES / 2
        || inner_id.len() > MAX_ID_BYTES
    {
        return None;
    }
    let id = format!(
        "{ENCRYPTED_ID_PREFIX}{}.{inner_id}",
        URL_SAFE_NO_PAD.encode(context.as_bytes())
    );
    (id.len() <= MAX_ID_BYTES).then_some(id)
}

pub fn parse_id(id: &str) -> Option<EncryptedId> {
    if id.len() > MAX_ID_BYTES {
        return None;
    }
    let (encoded, inner_id) = id.strip_prefix(ENCRYPTED_ID_PREFIX)?.split_once('.')?;
    if encoded.is_empty() || inner_id.is_empty() {
        return None;
    }
    let context = String::from_utf8(URL_SAFE_NO_PAD.decode(encoded).ok()?).ok()?;
    if context.is_empty() || context.len() > MAX_ID_BYTES / 2 {
        return None;
    }
    Some(EncryptedId {
        context,
        inner_id: inner_id.to_owned(),
    })
}

struct PendingObject {
    provider: Arc<dyn UploadProvider>,
    file: Option<UploadedFile>,
}

impl PendingObject {
    async fn cleanup(&mut self) -> Result<(), UploadError> {
        if let Some(file) = self.file.as_ref().filter(|file| !file.id.is_empty()) {
            self.provider
                .delete_file(&file.id)
                .await
                .map_err(|_| UploadError::CleanupFailed)?;
        }
        self.file = None;
        Ok(())
    }
}

impl Drop for PendingObject {
    fn drop(&mut self) {
        let Some(file) = self.file.take().filter(|file| !file.id.is_empty()) else {
            return;
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let provider = self.provider.clone();
        runtime.spawn(async move {
            let _ = provider.delete_file(&file.id).await;
        });
    }
}

struct Plaintext {
    input: DuplexStream,
    finished: oneshot::Receiver<Result<(), StreamError>>,
    cancel: CancellationToken,
    done: bool,
}

impl AsyncRead for Plaintext {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.done || buffer.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        let before = buffer.filled().len();
        match Pin::new(&mut self.input).poll_read(context, buffer) {
            Poll::Ready(Ok(())) if buffer.filled().len() == before => {}
            other => return other,
        }
        let status = match Pin::new(&mut self.finished).poll(context) {
            Poll::Ready(Ok(Ok(()))) => Ok(()),
            Poll::Ready(Ok(Err(error))) => Err(io::Error::new(io::ErrorKind::InvalidData, error)),
            Poll::Ready(Err(_)) => Err(io::Error::other(StreamError::Internal)),
            Poll::Pending => return Poll::Pending,
        };
        self.done = true;
        Poll::Ready(status)
    }
}

impl Drop for Plaintext {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}
