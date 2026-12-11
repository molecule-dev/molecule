use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

use async_trait::async_trait;
use aws_sdk_s3::{
    Client,
    error::ProvideErrorMetadata,
    primitives::{ByteStream, DateTime as S3DateTime},
    types::{
        ChecksumAlgorithm, CompletedMultipartUpload, CompletedPart, ObjectLockMode, StorageClass,
    },
};
use bytes::Bytes;
use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::middleware::validation::coerce_number;
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api::uploads::{
    FileStream, Upload, UploadError, UploadProvider, UploadedFile, is_active_type,
};
use tokio::io::AsyncReadExt;
use url::Url;
use uuid::{Uuid, Variant};

use crate::bucket;
use crate::storage::{AppliedRetention, Object, Storage};
use crate::{ConnectionOptions, Result, S3Error, endpoint, env, http_url, open_client};

const MIN_PART_BYTES: usize = 5 * 1024 * 1024;
const MAX_PART_BYTES: u64 = 5 * 1024 * 1024 * 1024;
const MAX_OBJECT_BYTES: u64 = 5 * 1024 * 1024 * 1024 * 1024;
const MAX_PARTS: usize = 10_000;

/// Per-store upload limits and optional S3 storage class.
#[derive(Clone, Debug)]
pub struct UploadOptions {
    /// Maximum size of any uploaded object.
    pub max_bytes: NonZeroUsize,
    /// Size of each multipart chunk. When unset, choose a size for the configured ceiling.
    pub part_size_bytes: Option<NonZeroUsize>,
    /// Storage class sent with both single-object and multipart uploads.
    pub storage_class: Option<StorageClass>,
}

impl UploadOptions {
    fn part_size(&self) -> Result<usize> {
        let max_bytes = self.max_bytes.get();
        let minimum = MIN_PART_BYTES.max(max_bytes.div_ceil(MAX_PARTS));
        let size = self.part_size_bytes.map_or(minimum, NonZeroUsize::get);
        if size < minimum || size as u64 > MAX_PART_BYTES || max_bytes as u64 > MAX_OBJECT_BYTES {
            return Err(S3Error::InvalidConfiguration);
        }
        Ok(size)
    }
}

/// Metadata for a file stored under the upload namespace.
#[derive(Debug)]
pub struct FileHead {
    pub bytes: u64,
    pub etag: Option<String>,
    pub last_modified: Option<DateTime<Utc>>,
}

/// Object Lock policy asserted on each upload to an Object Lock-enabled bucket.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ObjectRetention {
    pub mode: bucket::RetentionMode,
    pub days: NonZeroU32,
}

impl ObjectRetention {
    fn for_upload(self, now: DateTime<Utc>) -> Result<AppliedRetention> {
        let until = now
            .checked_add_signed(TimeDelta::days(i64::from(self.days.get())))
            .ok_or(S3Error::InvalidConfiguration)?;
        let mode = match self.mode {
            bucket::RetentionMode::Governance => ObjectLockMode::Governance,
            bucket::RetentionMode::Compliance => ObjectLockMode::Compliance,
        };
        Ok(AppliedRetention {
            mode,
            until: S3DateTime::from_millis(until.timestamp_millis()),
        })
    }
}

/// Checksum policy applied to uploaded objects.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ChecksumPolicy {
    Crc32,
    Crc32c,
    Sha1,
    Sha256,
    None,
}

impl ChecksumPolicy {
    fn algorithm(self) -> Option<ChecksumAlgorithm> {
        match self {
            Self::Crc32 => Some(ChecksumAlgorithm::Crc32),
            Self::Crc32c => Some(ChecksumAlgorithm::Crc32C),
            Self::Sha1 => Some(ChecksumAlgorithm::Sha1),
            Self::Sha256 => Some(ChecksumAlgorithm::Sha256),
            Self::None => None,
        }
    }
}

/// S3 upload storage with bounded reads and an attachment delivery policy.
pub struct Uploads {
    storage: Storage,
    max_bytes: NonZeroUsize,
    part_size: usize,
    storage_class: Option<StorageClass>,
    checksum: Option<ChecksumPolicy>,
    retention: Option<ObjectRetention>,
}

impl Uploads {
    /// Constrain upload operations to one bucket and object-key namespace.
    pub fn new(
        client: Client,
        bucket: String,
        prefix: String,
        max_bytes: NonZeroUsize,
    ) -> Result<Self> {
        Self::with_options(
            client,
            bucket,
            prefix,
            UploadOptions {
                max_bytes,
                part_size_bytes: None,
                storage_class: None,
            },
        )
    }

    /// Constrain upload operations and configure their multipart and storage policy.
    pub fn with_options(
        client: Client,
        bucket: String,
        prefix: String,
        options: UploadOptions,
    ) -> Result<Self> {
        let part_size = options.part_size()?;
        Ok(Self {
            storage: Storage::new(client, bucket, prefix)?,
            max_bytes: options.max_bytes,
            part_size,
            storage_class: options.storage_class,
            checksum: None,
            retention: None,
        })
    }

    /// Configure an S3 upload store from the environment and the AWS credential chain.
    pub fn from_environment(prefix: String, max_bytes: NonZeroUsize) -> Result<Self> {
        let bucket = env("AWS_S3_BUCKET")
            .or_else(|| env("BUCKET_NAME"))
            .ok_or(S3Error::InvalidConfiguration)?;
        let endpoint = endpoint(env("AWS_S3_ENDPOINT").or_else(|| env("AWS_ENDPOINT_URL_S3")))?;
        let region = env("AWS_S3_REGION")
            .or_else(|| env("AWS_REGION"))
            .unwrap_or_else(|| "us-east-1".to_owned());
        let force_path_style = env("AWS_S3_FORCE_PATH_STYLE").as_deref() == Some("true");
        let defaults = ConnectionOptions::default();
        let options = ConnectionOptions {
            connect_timeout: environment_millis("AWS_S3_CONNECTION_TIMEOUT_MS")
                .unwrap_or(defaults.connect_timeout),
            read_timeout: environment_millis("AWS_S3_SOCKET_TIMEOUT_MS")
                .unwrap_or(defaults.read_timeout),
            ..defaults
        };
        let client = open_client(endpoint, region, None, force_path_style, options)?;
        Self::new(client, bucket, prefix, max_bytes)
    }

    pub fn bucket(&self) -> &str {
        &self.storage.bucket
    }

    pub fn client(&self) -> &Client {
        &self.storage.client
    }

    /// Register the environment secret definitions for S3 uploads.
    pub fn register_secrets(definitions: &Definitions) {
        let mut access_key = Definition::required(
            "AWS_ACCESS_KEY_ID",
            "AWS access key ID — Create an IAM user with the needed policy (SES/S3/SQS) and create an access key under Security credentials.",
        );
        access_key.help_url = Some("https://console.aws.amazon.com/iam/".into());
        access_key.example = Some("AKIA...".into());
        definitions.register(access_key);

        let mut secret_key = Definition::required(
            "AWS_SECRET_ACCESS_KEY",
            "AWS secret access key — Shown once when creating the IAM access key — store it immediately.",
        );
        secret_key.help_url = Some("https://console.aws.amazon.com/iam/".into());
        definitions.register(secret_key);

        let mut bucket = Definition::required(
            "AWS_S3_BUCKET",
            "S3 bucket name — Name of the S3 bucket to store uploads in (create one in the S3 console).",
        );
        bucket.help_url = Some("https://console.aws.amazon.com/s3/".into());
        bucket.example = Some("my-app-uploads".into());
        definitions.register(bucket);

        let mut region = Definition::required(
            "AWS_S3_REGION",
            "S3 bucket region — The AWS region of your uploads bucket.",
        );
        region.required = false;
        region.example = Some("us-east-1".into());
        region.default = Some(SecretValue::new("us-east-1"));
        definitions.register(region);

        let mut endpoint = Definition::required(
            "AWS_S3_ENDPOINT",
            "S3 endpoint override — Endpoint URL for S3-compatible stores (MinIO, Cloudflare R2, DigitalOcean Spaces) — molecule's managed storage sets this automatically; leave empty for real AWS S3.",
        );
        endpoint.required = false;
        endpoint.example = Some("http://localhost:9000".into());
        definitions.register(endpoint);

        let mut force_path_style = Definition::required(
            "AWS_S3_FORCE_PATH_STYLE",
            "S3 path-style addressing — Set to 'true' for MinIO-style path addressing (http://host/bucket instead of virtual-hosted buckets); set automatically by molecule's managed storage. Leave unset for real AWS S3.",
        );
        force_path_style.required = false;
        force_path_style.example = Some("true".into());
        definitions.register(force_path_style);
    }

    /// Apply per-object retention independently of the bucket's default rule.
    pub fn with_retention(mut self, retention: ObjectRetention) -> Result<Self> {
        if self.checksum == Some(ChecksumPolicy::None) {
            return Err(S3Error::InvalidConfiguration);
        }
        retention.for_upload(Utc::now())?;
        self.retention = Some(retention);
        Ok(self)
    }

    /// Configure the checksum algorithm sent on uploads; `ChecksumPolicy::None` cannot be combined with retention.
    pub fn with_checksum(mut self, checksum: ChecksumPolicy) -> Result<Self> {
        if checksum == ChecksumPolicy::None && self.retention.is_some() {
            return Err(S3Error::InvalidConfiguration);
        }
        self.checksum = Some(checksum);
        Ok(self)
    }

    fn effective_checksum(&self) -> Option<ChecksumAlgorithm> {
        match self.checksum {
            Some(policy) => policy.algorithm(),
            None if self.retention.is_some() => Some(ChecksumAlgorithm::Crc32),
            None => None,
        }
    }

    /// Read the bucket's current versioning and default object retention policy.
    pub async fn describe_bucket_protection(&self) -> Result<bucket::BucketProtection> {
        bucket::describe(self.client(), self.bucket()).await
    }

    async fn put_multipart(
        &self,
        id: &str,
        mime: &str,
        first: Vec<u8>,
        upload: &mut Upload,
        retention: Option<AppliedRetention>,
    ) -> std::result::Result<(u64, Option<String>), UploadError> {
        self.storage.check(id).map_err(upload_error)?;
        let (mode, until) = retention.map_or((None, None), |retention| {
            (Some(retention.mode), Some(retention.until))
        });
        let checksum = self.effective_checksum();
        let created = self
            .client()
            .create_multipart_upload()
            .bucket(self.bucket())
            .key(id)
            .content_type(mime)
            .content_disposition("attachment")
            .set_storage_class(self.storage_class.clone())
            .set_checksum_algorithm(checksum.clone())
            .set_object_lock_mode(mode)
            .set_object_lock_retain_until_date(until)
            .send()
            .await
            .map_err(|_| UploadError::Unavailable)?;
        let upload_id = created.upload_id().ok_or(UploadError::Unavailable)?;
        let (parts, total) = match self
            .write_parts(id, upload_id, first, upload, checksum.as_ref())
            .await
        {
            Ok(parts) => parts,
            Err(error) => {
                self.abort_multipart(id, upload_id).await?;
                return Err(error);
            }
        };
        if upload.cancel.is_cancelled() {
            self.abort_multipart(id, upload_id).await?;
            return Err(UploadError::Aborted);
        }
        let completed = self
            .client()
            .complete_multipart_upload()
            .bucket(self.bucket())
            .key(id)
            .upload_id(upload_id)
            .if_none_match("*")
            .multipart_upload(
                CompletedMultipartUpload::builder()
                    .set_parts(Some(parts))
                    .build(),
            )
            .send()
            .await;
        let cancelled = upload.cancel.is_cancelled();
        if let Err(error) = &completed {
            self.abort_multipart(id, upload_id).await?;
            let conflict = error
                .raw_response()
                .is_some_and(|response| matches!(response.status().as_u16(), 409 | 412));
            if !conflict {
                self.storage
                    .delete(id)
                    .await
                    .map_err(|_| UploadError::CleanupFailed)?;
            }
        } else if cancelled {
            self.storage
                .delete(id)
                .await
                .map_err(|_| UploadError::CleanupFailed)?;
        }
        if cancelled {
            return Err(UploadError::Aborted);
        }
        let completed = completed.map_err(|_| UploadError::Unavailable)?;
        let location = completed
            .location()
            .and_then(|address| Url::parse(address).ok())
            .filter(http_url)
            .map(|address| address.to_string());
        Ok((total, location))
    }

    async fn write_parts(
        &self,
        id: &str,
        upload_id: &str,
        mut initial: Vec<u8>,
        upload: &mut Upload,
        checksum: Option<&ChecksumAlgorithm>,
    ) -> std::result::Result<(Vec<CompletedPart>, u64), UploadError> {
        let limit = self.max_bytes.get() as u64;
        let mut total = initial.len() as u64;
        let mut next = initial.split_off(self.part_size);
        let mut chunk = initial;
        let mut parts = Vec::new();
        while !chunk.is_empty() {
            if parts.len() == MAX_PARTS {
                return Err(UploadError::TooLarge);
            }
            let number = parts.len() as i32 + 1;
            let response = tokio::select! {
                biased;
                () = upload.cancel.cancelled() => return Err(UploadError::Aborted),
                result = self.client().upload_part().bucket(self.bucket()).key(id)
                    .upload_id(upload_id).part_number(number).body(ByteStream::from(chunk))
                    .set_checksum_algorithm(checksum.cloned())
                    .send() => {
                    result.map_err(|_| UploadError::Unavailable)?
                }
            };
            let etag = response.e_tag().ok_or(UploadError::Unavailable)?;
            let mut part = CompletedPart::builder().part_number(number).e_tag(etag);
            if let Some(algorithm) = checksum {
                match algorithm {
                    ChecksumAlgorithm::Crc32 => {
                        part = part.checksum_crc32(
                            response.checksum_crc32().ok_or(UploadError::Unavailable)?,
                        );
                    }
                    ChecksumAlgorithm::Crc32C => {
                        part = part.checksum_crc32_c(
                            response
                                .checksum_crc32_c()
                                .ok_or(UploadError::Unavailable)?,
                        );
                    }
                    ChecksumAlgorithm::Sha1 => {
                        part = part.checksum_sha1(
                            response.checksum_sha1().ok_or(UploadError::Unavailable)?,
                        );
                    }
                    ChecksumAlgorithm::Sha256 => {
                        part = part.checksum_sha256(
                            response.checksum_sha256().ok_or(UploadError::Unavailable)?,
                        );
                    }
                    _ => return Err(UploadError::Unavailable),
                }
            }
            parts.push(part.build());
            let allowance = (self.part_size - next.len()) as u64;
            let count = read_chunk(
                upload,
                &mut next,
                allowance.min((limit - total).saturating_add(1)),
            )
            .await?;
            total = total.saturating_add(count as u64);
            if total > limit {
                return Err(UploadError::TooLarge);
            }
            chunk = std::mem::take(&mut next);
        }
        Ok((parts, total))
    }

    async fn abort_multipart(
        &self,
        key: &str,
        upload_id: &str,
    ) -> std::result::Result<(), UploadError> {
        match self
            .client()
            .abort_multipart_upload()
            .bucket(self.bucket())
            .key(key)
            .upload_id(upload_id)
            .send()
            .await
        {
            Ok(_) => Ok(()),
            Err(error)
                if error
                    .as_service_error()
                    .and_then(ProvideErrorMetadata::code)
                    == Some("NoSuchUpload") =>
            {
                Ok(())
            }
            Err(_) => Err(UploadError::CleanupFailed),
        }
    }

    /// Read stored object length and provider metadata when the file exists.
    pub async fn head_file(&self, id: &str) -> std::result::Result<Option<FileHead>, UploadError> {
        if !self.valid_id(id) {
            return Ok(None);
        }
        let Some(head) = self.storage.head(id).await.map_err(upload_error)? else {
            // S3's HEAD has no response body. A missing bucket and a missing object
            // can both return the same 404, so check the bucket before returning None.
            let bucket_missing = self
                .client()
                .head_bucket()
                .bucket(self.bucket())
                .send()
                .await
                .err()
                .is_some_and(|error| {
                    error.as_service_error().is_some_and(|service| {
                        service.is_not_found() || service.code() == Some("NoSuchBucket")
                    })
                });
            if bucket_missing {
                return Err(UploadError::Unavailable);
            }
            return Ok(None);
        };
        let bytes = u64::try_from(head.content_length().unwrap_or_default())
            .map_err(|_| UploadError::Unavailable)?;
        let last_modified = head
            .last_modified()
            .and_then(|value| value.to_millis().ok())
            .and_then(DateTime::from_timestamp_millis);
        Ok(Some(FileHead {
            bytes,
            etag: head
                .e_tag()
                .filter(|value| !value.is_empty())
                .map(str::to_owned),
            last_modified,
        }))
    }

    fn valid_id(&self, id: &str) -> bool {
        let Some(suffix) = self.storage.suffix(id) else {
            return false;
        };
        self.storage.check(id).is_ok()
            && Uuid::parse_str(suffix).is_ok_and(|uuid| {
                uuid.get_version_num() == 4
                    && uuid.get_variant() == Variant::RFC4122
                    && uuid.to_string() == suffix
            })
    }
}

#[async_trait]
impl UploadProvider for Uploads {
    async fn head_exists(&self, id: &str) -> std::result::Result<Option<bool>, UploadError> {
        Ok(Some(self.head_file(id).await?.is_some()))
    }

    async fn upload(&self, mut upload: Upload) -> std::result::Result<UploadedFile, UploadError> {
        let mime = truncate(&upload.mime_type, 255);
        if !upload.allow_active_types && is_active_type(&upload.mime_type) {
            return Err(UploadError::RefusedType);
        }
        let retention = self
            .retention
            .map(|retention| retention.for_upload(Utc::now()))
            .transpose()
            .map_err(upload_error)?;
        let mut bytes = Vec::new();
        let limit = self.max_bytes.get() as u64;
        read_chunk(
            &mut upload,
            &mut bytes,
            limit.saturating_add(1).min(self.part_size as u64 + 1),
        )
        .await?;
        let size = bytes.len() as u64;
        if size > limit {
            return Err(UploadError::TooLarge);
        }
        if upload.cancel.is_cancelled() {
            return Err(UploadError::Aborted);
        }
        let id = self.storage.key(&Uuid::new_v4().to_string());
        let (size, location) = if bytes.len() > self.part_size {
            self.put_multipart(&id, &mime, bytes, &mut upload, retention)
                .await?
        } else {
            let result = self
                .storage
                .put_new_with_location(
                    &id,
                    Object {
                        body: Bytes::from(bytes),
                        content_type: &mime,
                        cache_control: None,
                        attachment: true,
                        storage_class: self.storage_class.clone(),
                        checksum: self.effective_checksum(),
                        retention,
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
            (size, result.map_err(upload_error)?)
        };
        Ok(UploadedFile {
            id,
            fieldname: upload.fieldname,
            filename: truncate(upload.filename.as_deref().unwrap_or_default(), 1023),
            encoding: truncate(&upload.encoding, 1023),
            mimetype: mime,
            size,
            uploaded: true,
            location,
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

async fn read_chunk(
    upload: &mut Upload,
    bytes: &mut Vec<u8>,
    limit: u64,
) -> std::result::Result<usize, UploadError> {
    let mut stream = (&mut upload.stream).take(limit);
    tokio::select! {
        biased;
        () = upload.cancel.cancelled() => Err(UploadError::Aborted),
        result = stream.read_to_end(bytes) => result.map_err(|_| UploadError::Unavailable),
    }
}

fn environment_millis(key: &str) -> Option<Duration> {
    let value = coerce_number(&serde_json::Value::String(env(key)?));
    Duration::try_from_secs_f64(value / 1_000.0)
        .ok()
        .filter(|duration| !duration.is_zero())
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
