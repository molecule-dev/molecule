//! Versioned gzip archive artifacts verified by reading back durable storage.

mod artifact;

use std::{io::Cursor, sync::Arc};

use async_trait::async_trait;
use molecule_api::{
    bond::Registry,
    project_archive::{
        ArchiveInput, ArchiveProvider, ArchiveResult, Error, Manifest, OrphanCleanup, Part,
        RestoreInput, RestoreResult, Status, Verification,
    },
    uploads::{UPLOADS, Upload, UploadError, UploadProvider},
};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

pub const DEFAULT_MAX_ARTIFACT_BYTES: usize = 512 * 1024 * 1024;
pub const DEFAULT_MAX_UNCOMPRESSED_BYTES: usize = 2 * 1024 * 1024 * 1024;

#[derive(Clone, Copy)]
pub struct Options {
    pub max_artifact_bytes: usize,
    pub max_uncompressed_bytes: usize,
    pub allow_empty: bool,
    pub verify_on_archive: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            max_artifact_bytes: DEFAULT_MAX_ARTIFACT_BYTES,
            max_uncompressed_bytes: DEFAULT_MAX_UNCOMPRESSED_BYTES,
            allow_empty: false,
            verify_on_archive: true,
        }
    }
}

pub struct ObjectStorage {
    storage: Arc<dyn UploadProvider>,
    options: Options,
}

impl ObjectStorage {
    pub fn new(storage: Arc<dyn UploadProvider>, options: Options) -> Result<Self, Error> {
        if options.max_artifact_bytes == 0 || options.max_uncompressed_bytes == 0 {
            return Err(Error::InvalidInput);
        }
        Ok(Self { storage, options })
    }

    pub fn from_bonds(registry: &Registry, options: Options) -> Result<Self, Error> {
        Self::new(
            registry.require(UPLOADS).map_err(|_| Error::Unavailable)?,
            options,
        )
    }

    async fn download(&self, id: &str) -> Result<Option<Vec<u8>>, Error> {
        let Some(stream) = self.storage.get_file(id).await.map_err(transfer_error)? else {
            return Ok(None);
        };
        let bound = self.options.max_artifact_bytes;
        let mut bytes = Vec::new();
        stream
            .take((bound as u64).saturating_add(1))
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| Error::Unavailable)?;
        if bytes.len() > bound {
            return Err(Error::SizeLimit);
        }
        Ok(Some(bytes))
    }

    async fn open(&self, bytes: Vec<u8>) -> Result<(Manifest, Vec<Part>, u64), Error> {
        let length = bytes.len() as u64;
        let options = self.options;
        let (manifest, parts) =
            tokio::task::spawn_blocking(move || artifact::decode(&bytes, options))
                .await
                .map_err(|_| Error::Unavailable)??;
        Ok((manifest, parts, length))
    }

    async fn verify(
        &self,
        storage_id: &str,
        checksum: [u8; 32],
        expected_parts: usize,
    ) -> Verification {
        let mut verification = Verification::default();
        let bytes = match self.download(storage_id).await {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return failed(verification, Error::MissingArtifact),
            Err(error) => return failed(verification, error),
        };
        verification.downloaded = true;
        let downloaded_checksum: [u8; 32] = Sha256::digest(&bytes).into();
        verification.checksum_matched = downloaded_checksum == checksum;
        if !verification.checksum_matched {
            return failed(verification, Error::InvalidArtifact);
        }
        let options = self.options;
        tokio::task::spawn_blocking(move || {
            artifact::verify(&bytes, options, expected_parts, verification)
        })
        .await
        .unwrap_or_else(|_| failed(Verification::default(), Error::Unavailable))
    }
}

#[async_trait]
impl ArchiveProvider for ObjectStorage {
    async fn archive(&self, input: ArchiveInput) -> Result<ArchiveResult, Error> {
        let options = self.options;
        let (manifest, archive) =
            tokio::task::spawn_blocking(move || artifact::encode(input, options))
                .await
                .map_err(|_| Error::Unavailable)??;
        let checksum: [u8; 32] = Sha256::digest(&archive).into();
        let bytes = archive.len() as u64;
        let uploaded = self
            .storage
            .upload(Upload {
                stream: Box::pin(Cursor::new(archive)),
                fieldname: "archive".into(),
                filename: Some(format!("{}.tar.gz", manifest.project_id)),
                encoding: "binary".into(),
                mime_type: "application/gzip".into(),
                allow_active_types: false,
                cancel: CancellationToken::new(),
            })
            .await
            .map_err(transfer_error)?;
        if uploaded.id.is_empty() || !uploaded.uploaded {
            return Err(Error::Unavailable);
        }
        let mut cleanup = OrphanCleanup::default();
        let expected_parts = manifest.entries.len();
        let verification = if self.options.verify_on_archive {
            let verification = self.verify(&uploaded.id, checksum, expected_parts).await;
            if !verification.is_complete() {
                cleanup.attempted = true;
                match self.storage.delete_file(&uploaded.id).await {
                    Ok(()) => cleanup.deleted = true,
                    Err(error) => cleanup.error = Some(transfer_error(error).to_string()),
                }
            }
            verification
        } else {
            Verification {
                error: Some("archive readback verification was skipped by configuration".into()),
                ..Verification::default()
            }
        };
        Ok(ArchiveResult {
            project_id: manifest.project_id.clone(),
            storage_id: uploaded.id,
            manifest,
            bytes,
            verification,
            orphan_cleanup: Some(cleanup),
        })
    }

    async fn restore(&self, input: RestoreInput) -> Result<RestoreResult, Error> {
        if input.storage_id.is_empty() {
            return Err(Error::InvalidInput);
        }
        let bytes = self
            .download(&input.storage_id)
            .await?
            .ok_or(Error::MissingArtifact)?;
        let (manifest, parts, _) = self.open(bytes).await?;
        Ok(RestoreResult {
            project_id: input.project_id,
            manifest,
            parts,
        })
    }

    async fn status(&self, storage_id: &str) -> Result<Option<Status>, Error> {
        let Some(bytes) = self.download(storage_id).await? else {
            return Ok(None);
        };
        let (manifest, _, bytes) = self.open(bytes).await?;
        Ok(Some(Status {
            project_id: manifest.project_id.clone(),
            storage_id: storage_id.to_owned(),
            archived_at: manifest.created_at.clone(),
            bytes,
            manifest,
        }))
    }

    async fn remove(&self, storage_id: &str) -> Result<(), Error> {
        if storage_id.is_empty() {
            return Err(Error::InvalidInput);
        }
        self.storage
            .delete_file(storage_id)
            .await
            .map_err(transfer_error)
    }
}

fn failed(mut verification: Verification, failure: Error) -> Verification {
    verification.error = Some(failure.to_string());
    verification
}

fn transfer_error(error: UploadError) -> Error {
    match error {
        UploadError::TooLarge => Error::SizeLimit,
        _ => Error::Unavailable,
    }
}
