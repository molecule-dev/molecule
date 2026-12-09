//! Upload streams, cancellation, and portable storage operations.

mod download;
mod refusal;

pub use download::{INLINE_UPLOAD_TYPES, SendUploadOptions, is_inline_upload_type, send_upload};
pub use refusal::{InvalidRefusalStatus, RefusalValue, UploadRefusal};

use std::fmt;
use std::pin::Pin;
use std::sync::Arc;

use async_trait::async_trait;
use serde::Serialize;
use tokio::io::AsyncRead;
use tokio_util::sync::CancellationToken;

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};
use crate::middleware::upload::{UploadOptions, UploadParser, create_upload_parser};

/// The configured provider for user uploads.
pub const UPLOADS: Category<dyn UploadProvider> = Category::new("uploads");

pub fn set_provider(
    registry: &Registry,
    provider: Arc<dyn UploadProvider>,
) -> Result<(), AlreadyBonded> {
    registry.register(UPLOADS, provider).map(|_| ())
}

pub fn get_provider(registry: &Registry) -> Result<Arc<dyn UploadProvider>, MissingBond> {
    registry.require(UPLOADS)
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.is_bonded(UPLOADS)
}

#[derive(Debug, Eq, PartialEq)]
pub enum ReceiveUploadsError {
    ActiveTypeListed(String),
    MissingParser(MissingBond),
}

impl fmt::Display for ReceiveUploadsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ActiveTypeListed(media_type) => write!(
                formatter,
                "receive_uploads lists {media_type}, a type a browser runs. Enable allow_active_types to store it and serve those files with send_upload."
            ),
            Self::MissingParser(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for ReceiveUploadsError {}

/// Resolve the bonded multipart parser after validating the upload route's content policy.
pub fn receive_uploads(
    registry: &Registry,
    options: UploadOptions,
) -> Result<UploadParser, ReceiveUploadsError> {
    if let Some(media_type) = options
        .types
        .iter()
        .find(|media_type| !options.allow_active_types && is_active_type(media_type))
    {
        return Err(ReceiveUploadsError::ActiveTypeListed(media_type.clone()));
    }
    create_upload_parser(registry, options).map_err(ReceiveUploadsError::MissingParser)
}

/// An asynchronous file stream owned by the request or provider.
pub type FileStream = Pin<Box<dyn AsyncRead + Send>>;

/// One incoming upload, with route-level content rules and a cancellation token.
pub struct Upload {
    pub stream: FileStream,
    pub fieldname: String,
    pub filename: Option<String>,
    pub encoding: String,
    pub mime_type: String,
    pub allow_active_types: bool,
    pub cancel: CancellationToken,
}

/// Metadata for a completed upload.
#[derive(Clone, Debug, Serialize)]
pub struct UploadedFile {
    pub id: String,
    pub fieldname: String,
    pub filename: String,
    pub encoding: String,
    pub mimetype: String,
    pub size: u64,
    pub uploaded: bool,
    pub location: Option<String>,
}

/// Upload errors distinguish a deliberate cancellation from a failed transfer.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum UploadError {
    InvalidConfiguration,
    RefusedType,
    Refused(Box<UploadRefusal>),
    TooLarge,
    Aborted,
    CleanupFailed,
    EncryptionUnavailable,
    InvalidEncryptionContext,
    EncryptionContextMismatch,
    Unavailable,
}

impl fmt::Display for UploadError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidConfiguration => "invalid upload configuration",
            Self::RefusedType => "upload type is refused",
            Self::Refused(_) => "upload refused by storage policy",
            Self::TooLarge => "upload exceeds the configured size limit",
            Self::Aborted => "upload aborted",
            Self::CleanupFailed => "upload cleanup failed",
            Self::EncryptionUnavailable => "stream encryption is unavailable",
            Self::InvalidEncryptionContext => "invalid upload encryption context",
            Self::EncryptionContextMismatch => "upload encryption context does not match",
            Self::Unavailable => "upload storage unavailable",
        })
    }
}

impl std::error::Error for UploadError {}

impl From<UploadRefusal> for UploadError {
    fn from(refusal: UploadRefusal) -> Self {
        Self::Refused(Box::new(refusal))
    }
}

/// Normalize a declared MIME type by removing parameters.
pub fn base_upload_type(mime_type: &str) -> String {
    mime_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim_matches(|character: char| {
            character == '\u{feff}' || (character.is_whitespace() && character != '\u{0085}')
        })
        .to_lowercase()
}

/// Determine whether the MIME type requires explicit permission to store.
pub fn is_active_type(mime_type: &str) -> bool {
    let base = base_upload_type(mime_type);
    let subtype = base
        .split_once('/')
        .map_or(base.as_str(), |(_, subtype)| subtype);
    matches!(base.as_str(), "text/html" | "text/xml" | "application/xml")
        || subtype.ends_with("+xml")
        || ["javascript", "ecmascript", "jscript", "livescript"]
            .iter()
            .any(|part| subtype.contains(part))
}

/// Durable file storage with a cancellable write and streaming reads.
#[async_trait]
pub trait UploadProvider: Send + Sync {
    async fn upload(&self, upload: Upload) -> Result<UploadedFile, UploadError>;
    async fn get_file(&self, id: &str) -> Result<Option<FileStream>, UploadError>;
    async fn delete_file(&self, id: &str) -> Result<(), UploadError>;
    async fn ping(&self) -> Result<(), UploadError>;

    /// Optionally report presence without reading the object contents.
    async fn head_exists(&self, _id: &str) -> Result<Option<bool>, UploadError> {
        Ok(None)
    }

    /// Release storage-provider resources owned by this application.
    async fn close(&self) -> Result<(), UploadError> {
        Ok(())
    }
}
