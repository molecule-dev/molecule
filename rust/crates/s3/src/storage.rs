use aws_sdk_s3::Client;
use aws_sdk_s3::error::ProvideErrorMetadata;
use aws_sdk_s3::operation::get_object::GetObjectOutput;
use aws_sdk_s3::operation::head_object::HeadObjectOutput;
use aws_sdk_s3::primitives::{ByteStream, DateTime};
use aws_sdk_s3::types::{
    ChecksumAlgorithm, Delete, ObjectIdentifier, ObjectLockMode, StorageClass,
};
use bytes::Bytes;

use crate::{Result, S3Error};

pub(crate) struct Storage {
    pub(crate) client: Client,
    pub(crate) bucket: String,
    prefix: String,
}

pub(crate) struct Object<'a> {
    pub(crate) body: Bytes,
    pub(crate) content_type: &'a str,
    pub(crate) cache_control: Option<&'a str>,
    pub(crate) attachment: bool,
    pub(crate) storage_class: Option<StorageClass>,
    pub(crate) retention: Option<AppliedRetention>,
}

pub(crate) struct AppliedRetention {
    pub(crate) mode: ObjectLockMode,
    pub(crate) until: DateTime,
}

impl Storage {
    pub(crate) fn new(client: Client, bucket: String, prefix: String) -> Result<Self> {
        let valid_bucket = (3..=63).contains(&bucket.len())
            && bucket.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'.')
            });
        if !valid_bucket
            || (!prefix.is_empty() && !key_shape(prefix.trim_end_matches('/')))
            || prefix.ends_with("//")
        {
            return Err(S3Error::InvalidConfiguration);
        }
        Ok(Self {
            client,
            bucket,
            prefix,
        })
    }

    pub(crate) fn key(&self, suffix: &str) -> String {
        format!("{}{suffix}", self.prefix)
    }

    pub(crate) fn suffix<'a>(&self, key: &'a str) -> Option<&'a str> {
        key.strip_prefix(&self.prefix)
    }

    pub(crate) fn check(&self, key: &str) -> Result<()> {
        if !key_shape(key) || !key.starts_with(&self.prefix) || key.len() <= self.prefix.len() {
            return Err(S3Error::InvalidKey);
        }
        Ok(())
    }

    pub(crate) async fn put_new(&self, key: &str, object: Object<'_>) -> Result<()> {
        self.check(key)?;
        let (mode, until) = object.retention.map_or((None, None), |retention| {
            (Some(retention.mode), Some(retention.until))
        });
        let result = self
            .client
            .put_object()
            .bucket(&self.bucket)
            .key(key)
            .body(ByteStream::from(object.body))
            .if_none_match("*")
            .content_type(object.content_type)
            .set_cache_control(object.cache_control.map(str::to_owned))
            .set_content_disposition(object.attachment.then(|| "attachment".to_owned()))
            .set_storage_class(object.storage_class)
            .set_checksum_algorithm(mode.as_ref().map(|_| ChecksumAlgorithm::Crc32))
            .set_object_lock_mode(mode)
            .set_object_lock_retain_until_date(until)
            .send()
            .await;
        match result {
            Ok(_) => Ok(()),
            Err(error)
                if error
                    .raw_response()
                    .is_some_and(|response| matches!(response.status().as_u16(), 409 | 412)) =>
            {
                Err(S3Error::Conflict)
            }
            Err(_) => Err(S3Error::Unavailable),
        }
    }

    pub(crate) async fn get(&self, key: &str) -> Result<Option<GetObjectOutput>> {
        self.check(key)?;
        match self
            .client
            .get_object()
            .bucket(&self.bucket)
            .key(key)
            .send()
            .await
        {
            Ok(object) => Ok(Some(object)),
            Err(error)
                if error
                    .as_service_error()
                    .is_some_and(|service| service.is_no_such_key()) =>
            {
                Ok(None)
            }
            Err(_) => Err(S3Error::Unavailable),
        }
    }

    pub(crate) async fn head(&self, key: &str) -> Result<Option<HeadObjectOutput>> {
        self.check(key)?;
        match self
            .client
            .head_object()
            .bucket(&self.bucket)
            .key(key)
            .send()
            .await
        {
            Ok(object) => Ok(Some(object)),
            Err(error)
                if error.as_service_error().is_some_and(|service| {
                    service.is_not_found() || service.code() == Some("NoSuchKey")
                }) =>
            {
                Ok(None)
            }
            Err(_) => Err(S3Error::Unavailable),
        }
    }

    pub(crate) async fn list(&self, prefix: &str) -> Result<Vec<String>> {
        let root = prefix.strip_suffix('/').ok_or(S3Error::InvalidKey)?;
        self.check(root)?;
        let mut token: Option<String> = None;
        let mut keys = Vec::new();
        loop {
            let response = self
                .client
                .list_objects_v2()
                .bucket(&self.bucket)
                .prefix(prefix)
                .set_continuation_token(token.clone())
                .send()
                .await
                .map_err(|_| S3Error::Unavailable)?;
            for entry in response.contents() {
                let key = entry.key().ok_or(S3Error::Unavailable)?;
                self.check(key)?;
                if !key.starts_with(prefix) {
                    return Err(S3Error::InvalidKey);
                }
                keys.push(key.to_owned());
            }
            if !response.is_truncated().unwrap_or_default() {
                return Ok(keys);
            }
            let next = response
                .next_continuation_token()
                .ok_or(S3Error::Unavailable)?;
            if token.as_deref() == Some(next) {
                return Err(S3Error::Unavailable);
            }
            token = Some(next.to_owned());
        }
    }

    pub(crate) async fn delete(&self, key: &str) -> Result<()> {
        self.check(key)?;
        self.client
            .delete_object()
            .bucket(&self.bucket)
            .key(key)
            .send()
            .await
            .map_err(|_| S3Error::Unavailable)?;
        Ok(())
    }

    pub(crate) async fn delete_many(&self, keys: &[String]) -> Result<()> {
        for key in keys {
            self.check(key)?;
        }
        for group in keys.chunks(1000) {
            let objects = group
                .iter()
                .map(|key| {
                    ObjectIdentifier::builder()
                        .key(key)
                        .build()
                        .map_err(|_| S3Error::InvalidKey)
                })
                .collect::<Result<Vec<_>>>()?;
            let batch = Delete::builder()
                .set_objects(Some(objects))
                .quiet(true)
                .build()
                .map_err(|_| S3Error::InvalidKey)?;
            let response = self
                .client
                .delete_objects()
                .bucket(&self.bucket)
                .delete(batch)
                .send()
                .await
                .map_err(|_| S3Error::Unavailable)?;
            if !response.errors().is_empty() {
                return Err(S3Error::Unavailable);
            }
        }
        Ok(())
    }

    pub(crate) async fn ping(&self) -> Result<()> {
        self.client
            .head_bucket()
            .bucket(&self.bucket)
            .send()
            .await
            .map_err(|_| S3Error::Unavailable)?;
        Ok(())
    }
}

fn key_shape(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 1024
        && !key.contains('\\')
        && !key.chars().any(char::is_control)
        && key
            .split('/')
            .all(|segment| !matches!(segment, "" | "." | ".."))
}
