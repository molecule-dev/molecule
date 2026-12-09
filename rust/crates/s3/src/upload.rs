use std::num::NonZeroUsize;

use async_trait::async_trait;
use aws_sdk_s3::Client;
use bytes::Bytes;
use chrono::{DateTime, Utc};
use molecule_api::uploads::{
    FileStream, Upload, UploadError, UploadProvider, UploadedFile, is_active_type,
};
use tokio::io::AsyncReadExt;
use uuid::Uuid;

use crate::bucket;
use crate::storage::{Object, Storage};
use crate::{Connection, Result, S3Error, credentials, endpoint, env};

/// Metadata for a file stored under the upload namespace.
#[derive(Debug)]
pub struct FileHead {
    pub bytes: u64,
    pub etag: Option<String>,
    pub last_modified: Option<DateTime<Utc>>,
}

/// S3 upload storage with bounded reads and an attachment delivery policy.
pub struct Uploads {
    storage: Storage,
    max_bytes: NonZeroUsize,
}

impl Uploads {
    /// Constrain upload operations to one bucket and object-key namespace.
    pub fn new(
        client: Client,
        bucket: String,
        prefix: String,
        max_bytes: NonZeroUsize,
    ) -> Result<Self> {
        Ok(Self {
            storage: Storage::new(client, bucket, prefix)?,
            max_bytes,
        })
    }

    /// Configure an S3 upload store from the AWS_S3_* environment variables.
    pub fn from_environment(prefix: String, max_bytes: NonZeroUsize) -> Result<Self> {
        let bucket = env("AWS_S3_BUCKET")
            .or_else(|| env("BUCKET_NAME"))
            .ok_or(S3Error::InvalidConfiguration)?;
        let connection = Connection {
            endpoint: endpoint(env("AWS_S3_ENDPOINT").or_else(|| env("AWS_ENDPOINT_URL_S3")))?,
            region: env("AWS_S3_REGION")
                .or_else(|| env("AWS_REGION"))
                .unwrap_or_else(|| "us-east-1".to_owned()),
            credentials: credentials(
                env("AWS_ACCESS_KEY_ID"),
                env("AWS_SECRET_ACCESS_KEY"),
                env("AWS_SESSION_TOKEN"),
            )?,
            force_path_style: env("AWS_S3_FORCE_PATH_STYLE").as_deref() == Some("true"),
        };
        Self::new(connection.open()?, bucket, prefix, max_bytes)
    }

    pub fn bucket(&self) -> &str {
        &self.storage.bucket
    }

    pub fn client(&self) -> &Client {
        &self.storage.client
    }

    /// Read the bucket's current versioning and default object retention policy.
    pub async fn describe_bucket_protection(&self) -> Result<bucket::BucketProtection> {
        bucket::describe(self.client(), self.bucket()).await
    }

    /// Read stored object length and provider metadata when the file exists.
    pub async fn head_file(&self, id: &str) -> std::result::Result<Option<FileHead>, UploadError> {
        if !self.valid_id(id) {
            return Ok(None);
        }
        let head = self.storage.head(id).await.map_err(upload_error)?;
        head.map(|head| {
            let bytes = head
                .content_length()
                .and_then(|length| u64::try_from(length).ok())
                .ok_or(UploadError::Unavailable)?;
            let last_modified = head
                .last_modified()
                .and_then(|value| value.to_millis().ok())
                .and_then(DateTime::from_timestamp_millis);
            Ok(FileHead {
                bytes,
                etag: head.e_tag().map(str::to_owned),
                last_modified,
            })
        })
        .transpose()
    }

    fn valid_id(&self, id: &str) -> bool {
        let Some(suffix) = self.storage.suffix(id) else {
            return false;
        };
        Uuid::parse_str(suffix)
            .is_ok_and(|uuid| uuid.get_version_num() == 4 && uuid.to_string() == suffix)
    }
}

#[async_trait]
impl UploadProvider for Uploads {
    async fn head_exists(&self, id: &str) -> std::result::Result<Option<bool>, UploadError> {
        Ok(Some(self.head_file(id).await?.is_some()))
    }

    async fn upload(&self, upload: Upload) -> std::result::Result<UploadedFile, UploadError> {
        let mime = truncate(&upload.mime_type, 255);
        if !upload.allow_active_types && is_active_type(&upload.mime_type) {
            return Err(UploadError::RefusedType);
        }
        let mut bytes = Vec::new();
        let limit = self.max_bytes.get() as u64;
        let mut stream = upload.stream.take(limit.saturating_add(1));
        tokio::select! {
            biased;
            () = upload.cancel.cancelled() => return Err(UploadError::Aborted),
            read = stream.read_to_end(&mut bytes) => read.map_err(|_| UploadError::Unavailable)?,
        };
        let size = bytes.len() as u64;
        if size > limit {
            return Err(UploadError::TooLarge);
        }
        if upload.cancel.is_cancelled() {
            return Err(UploadError::Aborted);
        }
        let id = self.storage.key(&Uuid::new_v4().to_string());
        let result = self
            .storage
            .put_new(
                &id,
                Object {
                    body: Bytes::from(bytes),
                    content_type: &mime,
                    cache_control: None,
                    attachment: true,
                },
            )
            .await;
        let cancelled = upload.cancel.is_cancelled();
        if result == Err(S3Error::Unavailable) || (cancelled && result.is_ok()) {
            self.storage
                .delete(&id)
                .await
                .map_err(|_| UploadError::CleanupFailed)?;
        }
        if cancelled {
            return Err(UploadError::Aborted);
        }
        result.map_err(upload_error)?;
        Ok(UploadedFile {
            id,
            fieldname: upload.fieldname,
            filename: truncate(upload.filename.as_deref().unwrap_or_default(), 1023),
            encoding: truncate(&upload.encoding, 1023),
            mimetype: mime,
            size,
            uploaded: true,
            location: None,
        })
    }

    async fn get_file(&self, id: &str) -> std::result::Result<Option<FileStream>, UploadError> {
        if !self.valid_id(id) {
            return Ok(None);
        }
        let object = self.storage.get(id).await.map_err(upload_error)?;
        Ok(object.map(|object| Box::pin(object.body.into_async_read()) as FileStream))
    }

    async fn delete_file(&self, id: &str) -> std::result::Result<(), UploadError> {
        if self.valid_id(id) {
            self.storage.delete(id).await.map_err(upload_error)?;
        }
        Ok(())
    }

    async fn ping(&self) -> std::result::Result<(), UploadError> {
        self.storage.ping().await.map_err(upload_error)
    }
}

fn upload_error(error: S3Error) -> UploadError {
    match error {
        S3Error::InvalidConfiguration | S3Error::InvalidKey => UploadError::InvalidConfiguration,
        S3Error::Conflict | S3Error::Unavailable => UploadError::Unavailable,
    }
}

fn truncate(value: &str, limit: usize) -> String {
    let mut length = 0;
    for (offset, character) in value.char_indices() {
        length += character.len_utf16();
        if length > limit {
            return value[..offset].to_owned();
        }
    }
    value.to_owned()
}
