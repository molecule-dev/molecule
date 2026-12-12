//! Upload streams, cancellation, and portable storage operations.

mod download;
mod refusal;

pub use download::{INLINE_UPLOAD_TYPES, SendUploadOptions, is_inline_upload_type, send_upload};
pub use refusal::{InvalidRefusalStatus, RefusalValue, UploadRefusal};

use std::fmt;
use std::pin::Pin;
use std::sync::Arc;

use async_trait::async_trait;
use http::Extensions;
use serde::Serialize;
use tokio::io::AsyncRead;
use tokio_util::sync::CancellationToken;

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};
use crate::i18n::{Interpolation, TranslateOptions, Values, translate};
use crate::middleware::upload::{ParsedUploads, UploadOptions, UploadParser, create_upload_parser};

/// The configured provider for user uploads.
pub const UPLOADS: Category<dyn UploadProvider> = Category::new("uploads");
pub(crate) const BLOCKED_TYPE_KEY: &str = "uploads.error.fileTypeBlocked";

pub fn set_provider(
    registry: &Registry,
    provider: Arc<dyn UploadProvider>,
) -> Result<(), AlreadyBonded> {
    registry.register(UPLOADS, provider).map(|_| ())
}

pub fn get_provider(registry: &Registry) -> Result<Arc<dyn UploadProvider>, MissingUploadProvider> {
    registry
        .require(UPLOADS)
        .map_err(|source| MissingUploadProvider {
            message: translate(
                registry,
                "uploads.error.noProvider",
                None,
                TranslateOptions {
                    default_value: Some(
                        "Upload provider not configured. Call setProvider() first.",
                    ),
                    ..TranslateOptions::default()
                },
            ),
            source,
        })
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.is_bonded(UPLOADS)
}

#[derive(Debug, Eq, PartialEq)]
pub struct MissingUploadProvider {
    message: String,
    source: MissingBond,
}

impl fmt::Display for MissingUploadProvider {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for MissingUploadProvider {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.source)
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum ReceiveUploadsError {
    ActiveTypeListed { media_type: String, message: String },
    MissingParser(MissingBond),
}

impl fmt::Display for ReceiveUploadsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ActiveTypeListed { message, .. } => formatter.write_str(message),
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
        let values = Values::from([(
            String::from("type"),
            Interpolation::Text(media_type.clone()),
        )]);
        return Err(ReceiveUploadsError::ActiveTypeListed {
            media_type: media_type.clone(),
            message: translate(
                registry,
                "uploads.error.activeTypeListed",
                Some(&values),
                TranslateOptions {
                    default_value: Some(
                        "receiveUploads() lists {{type}}, a type a browser runs. Pass allowActiveTypes: true to store it, and serve those files with sendUpload().",
                    ),
                    ..TranslateOptions::default()
                },
            ),
        });
    }
    create_upload_parser(registry, options).map_err(ReceiveUploadsError::MissingParser)
}

/// Return files still owned by this request, optionally limited to a form field.
pub fn get_uploads(extensions: &Extensions, field: Option<&str>) -> Vec<UploadedFile> {
    let Some(files) = extensions.get::<ParsedUploads>() else {
        return Vec::new();
    };
    field.map_or_else(|| files.files(), |field| files.files_for(field))
}

/// Discard files still owned by this request and retain any failed deletions for retry.
pub async fn discard_uploads(extensions: &Extensions) {
    if let Some(files) = extensions.get::<ParsedUploads>() {
        files.discard().await;
    }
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
    #[serde(skip_serializing_if = "Option::is_none")]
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

/// Types explicitly listed in the upload contract. The rules also catch related MIME types.
pub const BLOCKED_UPLOAD_TYPES: &[&str] = &[
    "text/html",
    "application/xhtml+xml",
    "application/javascript",
    "text/javascript",
    "application/x-javascript",
    "image/svg+xml",
    "text/xml",
    "application/xml",
];

/// Determine whether the MIME type requires explicit permission to store.
pub fn is_active_type(mime_type: &str) -> bool {
    is_active_base_type(&base_upload_type(mime_type))
}

fn is_active_base_type(base: &str) -> bool {
    let subtype = base.split_once('/').map_or(base, |(_, subtype)| subtype);
    BLOCKED_UPLOAD_TYPES.contains(&base)
        || subtype.ends_with("+xml")
        || ["javascript", "ecmascript", "jscript", "livescript"]
            .iter()
            .any(|part| subtype.contains(part))
}

/// Resolve the default refusal for active media before a provider reads its stream.
pub fn blocked_type_refusal(mime_type: &str, allow_active_types: bool) -> Option<UploadRefusal> {
    if allow_active_types {
        return None;
    }
    let base = base_upload_type(mime_type);
    is_active_base_type(&base).then(|| {
        UploadRefusal::new(
            BLOCKED_TYPE_KEY,
            "Files of type {{type}} cannot be uploaded.",
        )
        .with_value("type", RefusalValue::Text(base))
    })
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
