//! Route-level multipart parsing and cleanup for the bonded upload provider.

use std::collections::BTreeMap;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use futures_util::{StreamExt, stream};
use multer::{Constraints, Field, Multipart, SizeLimit};
use serde_json::{Map, json};
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::io::StreamReader;
use tokio_util::sync::CancellationToken;

use crate::bond::{Category, MissingBond, Registry};
use crate::i18n::{Interpolation, TranslateOptions, Values, translate};
use crate::logger::{Entry, LOGGER, Level};
use crate::uploads::{
    UPLOADS, Upload, UploadError, UploadProvider, UploadRefusal, UploadedFile, is_active_type,
};

pub const DEFAULT_MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;
pub const DEFAULT_MAX_FIELDS: usize = 20;
pub const DEFAULT_MAX_FIELD_BYTES: u64 = 64 * 1024;
pub const UPLOAD_PARSER_FACTORY: Category<dyn UploadParserFactory> =
    Category::new("middleware:body-parser:upload-factory");

#[derive(Clone, Debug)]
pub struct UploadOptions {
    pub field: String,
    pub max_file_bytes: u64,
    pub max_files: usize,
    pub types: Vec<String>,
    pub required: bool,
    pub max_fields: usize,
    pub max_field_bytes: u64,
    pub allow_active_types: bool,
}

impl UploadOptions {
    pub fn new(field: impl Into<String>) -> Self {
        Self {
            field: field.into(),
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            max_files: 1,
            types: Vec::new(),
            required: true,
            max_fields: DEFAULT_MAX_FIELDS,
            max_field_bytes: DEFAULT_MAX_FIELD_BYTES,
            allow_active_types: false,
        }
    }

    fn wire_limit(&self) -> u64 {
        const PART_HEADER_ALLOWANCE: u64 = 16 * 1024;
        let files = self
            .max_file_bytes
            .saturating_add(PART_HEADER_ALLOWANCE)
            .saturating_mul(self.max_files as u64);
        let fields = self
            .max_field_bytes
            .saturating_add(PART_HEADER_ALLOWANCE)
            .saturating_mul(self.max_fields as u64);
        files
            .saturating_add(fields)
            .saturating_add(PART_HEADER_ALLOWANCE)
    }
}

/// Text fields exposed to the route as submitted. Repeated names keep the last value.
#[derive(Clone, Debug)]
pub struct UploadFields(pub BTreeMap<String, String>);

/// Files still owned by the request, in arrival order.
#[derive(Clone)]
pub struct ParsedUploads(Arc<UploadBatch>);

impl ParsedUploads {
    pub fn files(&self) -> Vec<UploadedFile> {
        lock(&self.0.files).clone()
    }

    /// Look up the request's files for the configured upload field.
    pub fn files_for(&self, field: &str) -> Vec<UploadedFile> {
        if self.0.field == field {
            self.files()
        } else {
            Vec::new()
        }
    }

    /// Transfer cleanup ownership after the handler has removed or adopted a file.
    pub fn forget(&self, id: &str) -> Option<UploadedFile> {
        self.0.take_file(id).map(|(_, file)| file)
    }

    /// Remove files owned by a handler that reports failure in a successful HTTP response.
    /// Failed deletions remain listed so the handler or response cleanup can retry them.
    pub async fn discard(&self) {
        discard_batch(&self.0).await;
    }
}

pub trait UploadParserFactory: Send + Sync {
    fn create(&self, options: UploadOptions) -> UploadParser;
}

/// Resolve a multipart parser through the application's bonded factory.
pub fn create_upload_parser(
    registry: &Registry,
    options: UploadOptions,
) -> Result<UploadParser, MissingBond> {
    Ok(registry.require(UPLOAD_PARSER_FACTORY)?.create(options))
}

pub struct AxumUploadParser;

impl UploadParserFactory for AxumUploadParser {
    fn create(&self, options: UploadOptions) -> UploadParser {
        UploadParser {
            options: Arc::new(options),
            storage: None,
            warned_active_type: Arc::new(AtomicBool::new(false)),
        }
    }
}

type StorageResolver = dyn Fn(&Registry) -> Option<Arc<dyn UploadProvider>> + Send + Sync;

#[derive(Clone)]
pub struct UploadParser {
    options: Arc<UploadOptions>,
    storage: Option<Arc<StorageResolver>>,
    warned_active_type: Arc<AtomicBool>,
}

impl UploadParser {
    /// Select a route-specific storage provider when each request arrives.
    pub fn with_storage(
        mut self,
        resolve: impl Fn(&Registry) -> Option<Arc<dyn UploadProvider>> + Send + Sync + 'static,
    ) -> Self {
        self.storage = Some(Arc::new(resolve));
        self
    }

    /// Apply to upload routes before adding authentication as the outer layer.
    pub fn mount<S: Clone + Send + Sync + 'static>(&self, routes: Router<S>) -> Router<S> {
        routes.route_layer(from_fn_with_state(self.clone(), handle_uploads))
    }
}

struct UploadBatch {
    field: String,
    files: Mutex<Vec<UploadedFile>>,
    cleanup: AsyncMutex<()>,
    cancel: CancellationToken,
    registry: Arc<Registry>,
    storage: Arc<dyn UploadProvider>,
}

impl UploadBatch {
    fn take_file(&self, id: &str) -> Option<(usize, UploadedFile)> {
        let mut files = lock(&self.files);
        let index = files.iter().position(|file| file.id == id)?;
        Some((index, files.remove(index)))
    }

    async fn delete(&self, id: &str) -> bool {
        if self.storage.delete_file(id).await.is_ok() {
            return true;
        }
        if let Some(logger) = self.registry.get(LOGGER) {
            logger.emit(Entry {
                level: Level::Warn,
                message: "Upload storage cleanup failed",
                fields: &Map::new(),
            });
        }
        false
    }

    async fn discard_now(&self) {
        self.cancel.cancel();
        let _cleanup = self.cleanup.lock().await;
        let ids: Vec<_> = lock(&self.files)
            .iter()
            .map(|file| file.id.clone())
            .collect();
        for id in ids {
            let Some((index, file)) = self.take_file(&id) else {
                continue;
            };
            if !self.delete(&id).await {
                let mut files = lock(&self.files);
                let index = index.min(files.len());
                files.insert(index, file);
            }
        }
    }
}

struct Receiving(Option<Arc<UploadBatch>>);

impl Drop for Receiving {
    fn drop(&mut self) {
        if let Some(batch) = self.0.take() {
            batch.cancel.cancel();
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move { batch.discard_now().await });
            }
        }
    }
}

async fn discard_batch(batch: &Arc<UploadBatch>) {
    let batch = Arc::clone(batch);
    let _ = tokio::spawn(async move { batch.discard_now().await }).await;
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone, Copy)]
enum Failure {
    NotMultipart,
    Malformed,
    PayloadTooLarge,
    FileTooLarge,
    TooManyFiles,
    MissingFile,
    InvalidType,
    Storage,
}

impl Failure {
    fn answer(self, registry: &Registry, options: &UploadOptions) -> Response {
        let field = &options.field;
        let mut values = Values::new();
        let (status, key, fallback) = match self {
            Self::NotMultipart => {
                values.insert("field".to_owned(), Interpolation::Text(field.clone()));
                (
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "middleware.error.notMultipart",
                    format!("Send the file as multipart/form-data in the \"{field}\" field."),
                )
            }
            Self::Malformed => (
                StatusCode::BAD_REQUEST,
                "middleware.error.badRequest",
                "Bad request.".to_owned(),
            ),
            Self::PayloadTooLarge => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "middleware.error.payloadTooLarge",
                "The request is too large.".to_owned(),
            ),
            Self::FileTooLarge => {
                let size = format_byte_limit(options.max_file_bytes);
                values.insert("limit".to_owned(), Interpolation::Text(size.clone()));
                (
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "middleware.error.fileTooLarge",
                    format!("The file is larger than {size}."),
                )
            }
            Self::TooManyFiles => {
                values.insert(
                    "max".to_owned(),
                    Interpolation::Number(options.max_files as f64),
                );
                (
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "middleware.error.tooManyFiles",
                    format!("Too many files. The limit is {}.", options.max_files),
                )
            }
            Self::MissingFile => {
                values.insert("field".to_owned(), Interpolation::Text(field.clone()));
                (
                    StatusCode::BAD_REQUEST,
                    "middleware.error.fileMissing",
                    format!("Send a file in the \"{field}\" field."),
                )
            }
            Self::InvalidType if !options.types.is_empty() => {
                let types = options.types.join(", ");
                values.insert("types".to_owned(), Interpolation::Text(types.clone()));
                (
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "middleware.error.fileTypeNotAllowed",
                    format!("This file type is not allowed. Allowed types: {types}."),
                )
            }
            Self::InvalidType => (
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "middleware.error.fileTypeNotAllowed",
                "This file type is not allowed.".to_owned(),
            ),
            Self::Storage => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "middleware.error.internalServerError",
                "Something went wrong.".to_owned(),
            ),
        };
        translated_answer(registry, status, key, &fallback, &values)
    }
}

fn translated_answer(
    registry: &Registry,
    status: StatusCode,
    key: &str,
    fallback: &str,
    values: &Values,
) -> Response {
    let error = translate(
        registry,
        key,
        Some(values),
        TranslateOptions {
            default_value: Some(fallback),
            ..TranslateOptions::default()
        },
    );
    (status, Json(json!({"error": error, "errorKey": key}))).into_response()
}

enum ReceiptError {
    General(Failure),
    UnexpectedFile(String),
    ActiveType(String),
    ProviderRefusal(Box<UploadRefusal>),
}

impl From<Failure> for ReceiptError {
    fn from(value: Failure) -> Self {
        Self::General(value)
    }
}

impl ReceiptError {
    fn answer(self, registry: &Registry, options: &UploadOptions, warned: &AtomicBool) -> Response {
        match self {
            Self::General(failure) => failure.answer(registry, options),
            Self::UnexpectedFile(field) => translated_answer(
                registry,
                StatusCode::BAD_REQUEST,
                "middleware.error.unexpectedFile",
                &format!(
                    "Send the file in the \"{}\" field, not \"{field}\".",
                    options.field
                ),
                &Values::from([
                    ("field".to_owned(), Interpolation::Text(field)),
                    (
                        "expected".to_owned(),
                        Interpolation::Text(options.field.clone()),
                    ),
                ]),
            ),
            Self::ActiveType(media_type) => {
                if let Some(logger) = registry.get(LOGGER) {
                    let (level, message) = if warned.swap(true, Ordering::Relaxed) {
                        (Level::Debug, "Upload refused another active media type")
                    } else {
                        (
                            Level::Warn,
                            "Upload refused an active media type. Enable allow_active_types only on routes that serve files with send_upload.",
                        )
                    };
                    logger.emit(Entry {
                        level,
                        message,
                        fields: &Map::new(),
                    });
                }
                translated_answer(
                    registry,
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "uploads.error.fileTypeBlocked",
                    &format!("Files of type {media_type} cannot be uploaded."),
                    &Values::from([("type".to_owned(), Interpolation::Text(media_type.clone()))]),
                )
            }
            Self::ProviderRefusal(refusal) => {
                let values = refusal
                    .values
                    .into_iter()
                    .map(|(name, value)| (name, Interpolation::from(value)))
                    .collect();
                translated_answer(
                    registry,
                    refusal.status,
                    &refusal.error_key,
                    &refusal.default_value,
                    &values,
                )
            }
        }
    }
}

pub fn format_byte_limit(bytes: u64) -> String {
    for (unit, multiplier) in [("MB", 1024 * 1024), ("KB", 1024)] {
        if bytes >= multiplier {
            let rounded = (bytes as f64 / multiplier as f64 * 10.0).round() / 10.0;
            return format!("{rounded} {unit}");
        }
    }
    format!("{bytes} B")
}

pub fn accepts_type(types: &[String], declared: &str) -> bool {
    let declared = declared
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    types.is_empty()
        || types.iter().any(|allowed| {
            let allowed = allowed.trim().to_ascii_lowercase();
            allowed
                .strip_suffix('*')
                .filter(|prefix| prefix.ends_with('/'))
                .map_or_else(
                    || declared == allowed,
                    |prefix| declared.starts_with(prefix),
                )
        })
}

async fn handle_uploads(
    State(UploadParser {
        options,
        storage,
        warned_active_type,
    }): State<UploadParser>,
    request: Request,
    next: Next,
) -> Response {
    let registry = request
        .extensions()
        .get::<Arc<Registry>>()
        .cloned()
        .unwrap_or_default();
    let content_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let media_type = content_type.split(';').next().unwrap_or_default().trim();
    if !media_type.eq_ignore_ascii_case("multipart/form-data") {
        return Failure::NotMultipart.answer(&registry, &options);
    }
    let Ok(boundary) = multer::parse_boundary(content_type) else {
        return Failure::Malformed.answer(&registry, &options);
    };
    let storage = match storage {
        Some(resolve) => resolve(&registry),
        None => registry.get(UPLOADS),
    };
    let Some(storage) = storage else {
        return Failure::Storage.answer(&registry, &options);
    };
    let (mut parts, body) = request.into_parts();
    let batch = Arc::new(UploadBatch {
        field: options.field.clone(),
        files: Mutex::default(),
        cleanup: AsyncMutex::default(),
        cancel: CancellationToken::new(),
        registry,
        storage,
    });
    let mut receiving = Receiving(Some(Arc::clone(&batch)));
    let constraints =
        Constraints::new().size_limit(SizeLimit::new().whole_stream(options.wire_limit()));
    let multipart = Multipart::with_constraints(body.into_data_stream(), boundary, constraints);
    let fields = match receive(multipart, &options, &batch).await {
        Ok(fields) => fields,
        Err(error) => {
            discard_batch(&batch).await;
            receiving.0 = None;
            return error.answer(&batch.registry, &options, &warned_active_type);
        }
    };
    receiving.0 = None;
    parts.extensions.insert(UploadFields(fields));
    parts.extensions.insert(ParsedUploads(Arc::clone(&batch)));
    let response = next
        .run(Request::from_parts(parts, axum::body::Body::empty()))
        .await;
    if response.status().as_u16() >= 400 {
        discard_batch(&batch).await;
    }
    response
}

async fn receive(
    mut multipart: Multipart<'static>,
    options: &UploadOptions,
    batch: &Arc<UploadBatch>,
) -> Result<BTreeMap<String, String>, ReceiptError> {
    let mut fields = BTreeMap::new();
    let mut text_count = 0;
    let mut file_count = 0;
    while let Some(mut part) = multipart.next_field().await.map_err(parse_failure)? {
        let name = part.name().ok_or(Failure::Malformed)?.to_owned();
        let mime = part
            .content_type()
            .map(|value| value.essence_str().to_owned());
        let file =
            part.file_name().is_some() || mime.as_deref() == Some("application/octet-stream");
        if file {
            if name != options.field {
                return Err(ReceiptError::UnexpectedFile(name));
            }
            if file_count >= options.max_files {
                return Err(Failure::TooManyFiles.into());
            }
            let mime = mime.unwrap_or_else(|| "text/plain".to_owned());
            if !accepts_type(&options.types, &mime) {
                return Err(Failure::InvalidType.into());
            }
            if !options.allow_active_types && is_active_type(&mime) {
                return Err(ReceiptError::ActiveType(mime));
            }
            store_file(part, name, mime, options, Arc::clone(batch)).await?;
            file_count += 1;
        } else {
            if text_count >= options.max_fields || name.len() as u64 > options.max_field_bytes {
                return Err(Failure::PayloadTooLarge.into());
            }
            let mut field = Vec::new();
            while let Some(chunk) = part.chunk().await.map_err(parse_failure)? {
                if (field.len() as u64).saturating_add(chunk.len() as u64) > options.max_field_bytes
                {
                    return Err(Failure::PayloadTooLarge.into());
                }
                field.extend_from_slice(&chunk);
            }
            fields.insert(name, String::from_utf8_lossy(&field).into_owned());
            text_count += 1;
        }
    }
    if options.required && file_count == 0 {
        return Err(Failure::MissingFile.into());
    }
    Ok(fields)
}

fn parse_failure(error: multer::Error) -> Failure {
    match error {
        multer::Error::StreamSizeExceeded { .. } | multer::Error::FieldSizeExceeded { .. } => {
            Failure::PayloadTooLarge
        }
        _ => Failure::Malformed,
    }
}

async fn store_file(
    part: Field<'static>,
    fieldname: String,
    mime_type: String,
    options: &UploadOptions,
    batch: Arc<UploadBatch>,
) -> Result<(), ReceiptError> {
    let filename = part.file_name().map(|name| {
        name.rsplit(['/', '\\'])
            .next()
            .unwrap_or_default()
            .to_owned()
    });
    let encoding = part
        .headers()
        .get("content-transfer-encoding")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("7bit")
        .to_ascii_lowercase();
    let mut count = 0_u64;
    let limit = options.max_file_bytes;
    let complete = Arc::new(AtomicBool::new(false));
    let failure = Arc::new(Mutex::new(None));
    let report = Arc::clone(&failure);
    let complete_stream = Arc::clone(&complete);
    let stream = part
        .map(move |chunk| {
            let outcome = chunk.map_err(parse_failure).and_then(|bytes| {
                count = count.saturating_add(bytes.len() as u64);
                if count > limit {
                    Err(Failure::FileTooLarge)
                } else {
                    Ok(bytes)
                }
            });
            outcome.map_err(|error| {
                *lock(&report) = Some(error);
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "multipart upload stream refused",
                )
            })
        })
        .chain(stream::once(async move {
            complete_stream.store(true, Ordering::Release);
            Ok(Bytes::new())
        }));
    let upload = Upload {
        stream: Box::pin(StreamReader::new(stream)),
        fieldname,
        filename,
        encoding,
        mime_type,
        allow_active_types: options.allow_active_types,
        cancel: batch.cancel.clone(),
    };
    // Dropping the request signals cancellation while the provider still owns its cleanup future.
    tokio::spawn(async move {
        let stored = batch.storage.upload(upload).await;
        let failed_stream = lock(&failure).take();
        let file = match stored {
            Ok(file) => file,
            Err(error) => {
                if let Some(error) = failed_stream {
                    return Err(error.into());
                }
                return Err(match error {
                    UploadError::RefusedType => Failure::InvalidType.into(),
                    UploadError::Refused(refusal) => ReceiptError::ProviderRefusal(refusal),
                    UploadError::TooLarge => Failure::FileTooLarge.into(),
                    _ => Failure::Storage.into(),
                });
            }
        };
        if let Some(error) = failed_stream {
            batch.delete(&file.id).await;
            return Err(error.into());
        }
        if !complete.load(Ordering::Acquire) {
            batch.delete(&file.id).await;
            return Err(Failure::Storage.into());
        }
        {
            let mut files = lock(&batch.files);
            if !batch.cancel.is_cancelled() {
                files.push(file);
                return Ok(());
            }
        }
        batch.delete(&file.id).await;
        Err(Failure::Storage.into())
    })
    .await
    .map_err(|_| Failure::Storage)?
}
