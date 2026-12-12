use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroUsize;

use async_trait::async_trait;
use aws_sdk_s3::Client;
use bytes::Bytes;
use chrono::{SecondsFormat, Utc};
use futures_util::{StreamExt, stream::FuturesUnordered};
use molecule_api::deploy_target::{
    DeployContext, DeployError, DeployTarget, File, Hosts, Id, Manifest, ManifestFile,
    ManifestFormat, Origin, Phase, Release, Request,
};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use sha2::{Digest, Sha256};
use url::Url;

use crate::storage::{Object, Storage};
use crate::{Connection, Result, S3Error, credentials, endpoint, env, http_url};

type DeployResult<T> = std::result::Result<T, DeployError>;
const IMMUTABLE: &str = "public, max-age=31536000, immutable";
const CLAIM: &str = ".publishing";
/// Default namespace used by published Molecule static targets.
pub const DEFAULT_SITE_PREFIX: &str = "sites/";
const OBJECT_URL_SEGMENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// Publishes static files and a manifest into a scoped S3 namespace.
pub struct StaticSite {
    storage: Storage,
    public_url: Url,
    upload_concurrency: NonZeroUsize,
    name: Id,
}

impl StaticSite {
    /// Configure an S3 namespace and the base URL at which its objects are served.
    pub fn new(client: Client, bucket: String, prefix: String, public_url: Url) -> Result<Self> {
        if !http_url(&public_url) {
            return Err(S3Error::InvalidConfiguration);
        }
        let prefix = prefix.trim_matches('/');
        let prefix = if prefix.is_empty() {
            String::new()
        } else {
            format!("{prefix}/")
        };
        Ok(Self {
            storage: Storage::new(client, bucket, prefix)?,
            public_url,
            upload_concurrency: NonZeroUsize::new(16).expect("positive upload concurrency"),
            name: Id::new("s3").expect("valid S3 target name"),
        })
    }

    /// Set the maximum number of asset uploads in flight per release.
    pub fn with_upload_concurrency(mut self, limit: NonZeroUsize) -> Self {
        self.upload_concurrency = limit;
        self
    }

    /// Set the target identifier recorded on published releases.
    pub fn with_name(mut self, name: Id) -> Self {
        self.name = name;
        self
    }

    /// Configure the target from DEPLOY_TARGET_S3_* variables.
    pub fn from_environment(prefix: String) -> Result<Self> {
        let bucket = env("DEPLOY_TARGET_S3_BUCKET").ok_or(S3Error::InvalidConfiguration)?;
        let public_url =
            endpoint(env("DEPLOY_TARGET_S3_PUBLIC_URL"))?.ok_or(S3Error::InvalidConfiguration)?;
        let configured = (
            env("DEPLOY_TARGET_S3_ACCESS_KEY_ID"),
            env("DEPLOY_TARGET_S3_SECRET_ACCESS_KEY"),
        );
        let credentials = match configured {
            (None, None) => credentials(
                env("AWS_ACCESS_KEY_ID"),
                env("AWS_SECRET_ACCESS_KEY"),
                env("AWS_SESSION_TOKEN"),
            ),
            (access, secret) => credentials(access, secret, env("DEPLOY_TARGET_S3_SESSION_TOKEN")),
        }?;
        let connection = Connection {
            endpoint: endpoint(env("DEPLOY_TARGET_S3_ENDPOINT"))?,
            region: env("DEPLOY_TARGET_S3_REGION").unwrap_or_else(|| "auto".to_owned()),
            credentials,
            force_path_style: env("DEPLOY_TARGET_S3_FORCE_PATH_STYLE").as_deref() == Some("true"),
        };
        Self::new(connection.open()?, bucket, prefix, public_url)
    }

    fn public_object(&self, key: &str) -> String {
        let path = key
            .split('/')
            .map(|part| utf8_percent_encode(part, OBJECT_URL_SEGMENT).to_string())
            .collect::<Vec<_>>()
            .join("/");
        format!("{}/{path}", self.public_url.as_str().trim_end_matches('/'))
    }

    async fn publish(
        &self,
        root: &str,
        request: &Request<'_>,
        manifest: &Manifest,
        bytes: Bytes,
        created: &mut Vec<String>,
    ) -> DeployResult<()> {
        let mut files = request.files.iter();
        let mut pending = FuturesUnordered::new();
        let mut result = Ok(());
        loop {
            // Drain uploads already in flight after a failure or cancellation so cleanup
            // knows every key this release may have written.
            if result.is_ok() && !request.cancel.is_cancelled() {
                let available = self.upload_concurrency.get() - pending.len();
                for file in files.by_ref().take(available) {
                    pending.push(self.upload_asset(
                        root,
                        file,
                        &manifest.files[&file.path].content_type,
                    ));
                }
            }
            let Some((key, written)) = pending.next().await else {
                break;
            };
            if matches!(written, Ok(()) | Err(S3Error::Unavailable)) {
                created.push(key);
            }
            result = result.and(written.map_err(deploy_error));
        }
        result?;
        if request.cancel.is_cancelled() {
            return Err(DeployError::Cancelled);
        }
        let key = format!("{root}manifest.json");
        let written = self
            .storage
            .put_new(
                &key,
                Object {
                    body: bytes,
                    content_type: "application/json; charset=utf-8",
                    cache_control: Some(IMMUTABLE),
                    attachment: false,
                    storage_class: None,
                    checksum: None,
                    retention: None,
                },
            )
            .await;
        if written == Err(S3Error::Unavailable)
            && self
                .storage
                .head(&key)
                .await
                .is_ok_and(|manifest| manifest.is_some())
        {
            return Ok(());
        }
        written.map_err(deploy_error)
    }

    async fn upload_asset(
        &self,
        root: &str,
        file: &File,
        content_type: &str,
    ) -> (String, Result<()>) {
        let key = format!("{root}files{}", file.path.as_str());
        let written = self
            .storage
            .put_new(
                &key,
                Object {
                    body: file.body.clone(),
                    content_type,
                    cache_control: Some(IMMUTABLE),
                    attachment: false,
                    storage_class: None,
                    checksum: None,
                    retention: None,
                },
            )
            .await;
        (key, written)
    }

    async fn discard(&self, keys: &[String], claim: &str) -> DeployResult<()> {
        self.storage
            .delete_many(keys)
            .await
            .map_err(|_| DeployError::CleanupFailed)?;
        self.storage
            .delete(claim)
            .await
            .map_err(|_| DeployError::CleanupFailed)
    }
}

#[async_trait]
impl DeployTarget for StaticSite {
    fn name(&self) -> &str {
        self.name.as_str()
    }

    fn hosts(&self) -> Hosts {
        Hosts::StaticFiles
    }

    async fn deploy(&self, request: Request<'_>) -> DeployResult<Release> {
        self.deploy_with_context(request, DeployContext::default())
            .await
    }

    async fn deploy_with_context(
        &self,
        request: Request<'_>,
        context: DeployContext<'_>,
    ) -> DeployResult<Release> {
        let root = self.storage.key(&format!(
            "{}/{}/",
            request.site_id.as_str(),
            request.release_id.as_str()
        ));
        let mut files = BTreeMap::new();
        let mut size = 0_u64;
        for file in request.files {
            self.storage
                .check(&format!("{root}files{}", file.path.as_str()))
                .map_err(deploy_error)?;
            let file_size = file.body.len() as u64;
            size = size
                .checked_add(file_size)
                .ok_or(DeployError::InvalidRequest)?;
            let digest = format!("{:x}", Sha256::digest(&file.body));
            let file_info = ManifestFile {
                content_type: content_type_for(file.path.as_str(), file.content_type.as_deref()),
                size: file_size,
                etag: digest[..32].to_owned(),
            };
            if files.insert(file.path.clone(), file_info).is_some() {
                return Err(DeployError::InvalidRequest);
            }
        }
        if !files.keys().any(|path| path.as_str() == "/index.html") {
            return Err(DeployError::InvalidRequest);
        }
        let manifest = Manifest {
            format: ManifestFormat::V1,
            site_id: request.site_id.clone(),
            release_id: request.release_id.clone(),
            published_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            routing: request.routing.clone(),
            files,
        };
        let payload = serde_json::to_vec(&manifest).map_err(|_| DeployError::InvalidRequest)?;
        let manifest_key = format!("{root}manifest.json");
        let claim = format!("{root}{CLAIM}");
        let origin = Origin::StaticFiles {
            files_base_url: self.public_object(&format!("{root}files/")),
            manifest_url: self.public_object(&manifest_key),
        };
        if request.cancel.is_cancelled() {
            return Err(DeployError::Cancelled);
        }
        if self
            .storage
            .head(&manifest_key)
            .await
            .map_err(deploy_error)?
            .is_some()
        {
            return Err(DeployError::Conflict);
        }
        self.storage
            .put_new(
                &claim,
                Object {
                    body: Bytes::new(),
                    content_type: "application/octet-stream",
                    cache_control: None,
                    attachment: true,
                    storage_class: None,
                    checksum: None,
                    retention: None,
                },
            )
            .await
            .map_err(deploy_error)?;
        let exists = self.storage.head(&manifest_key).await.map_err(deploy_error);
        if !matches!(exists, Ok(None)) {
            self.storage
                .delete(&claim)
                .await
                .map_err(|_| DeployError::CleanupFailed)?;
            return Err(exists.err().unwrap_or(DeployError::Conflict));
        }
        context.report_phase(Phase::Publishing);
        context.report_log(&format!(
            "Uploading {} files ({size} bytes)",
            request.files.len()
        ));
        let mut created = Vec::with_capacity(request.files.len());
        if let Err(error) = self
            .publish(
                &root,
                &request,
                &manifest,
                Bytes::from(payload),
                &mut created,
            )
            .await
        {
            match self.storage.head(&manifest_key).await {
                Ok(None) => self.discard(&created, &claim).await?,
                Ok(Some(_)) => {
                    self.storage
                        .delete(&claim)
                        .await
                        .map_err(|_| DeployError::CleanupFailed)?;
                }
                Err(_) => return Err(DeployError::CleanupFailed),
            }
            return Err(error);
        }
        // The manifest authorizes serving the complete release even if deleting the claim fails.
        let _claim_cleanup = self.storage.delete(&claim).await;
        Ok(Release {
            target: self.name().to_owned(),
            site_id: request.site_id.clone(),
            release_id: request.release_id.clone(),
            origin,
            url: None,
            routing: request.routing,
            file_count: request.files.len(),
            bytes: size,
        })
    }

    async fn remove(&self, site: &Id, keep_release_ids: &[Id]) -> DeployResult<()> {
        let root = self.storage.key(&format!("{}/", site.as_str()));
        let keep = keep_release_ids
            .iter()
            .map(Id::as_str)
            .collect::<BTreeSet<_>>();
        let keys = self.storage.list(&root).await.map_err(deploy_error)?;
        let keys_to_delete = keys
            .into_iter()
            .filter(|key| {
                let relative = &key[root.len()..];
                let release = relative.split('/').next().unwrap_or_default();
                !keep.contains(release)
            })
            .collect::<Vec<_>>();
        for claim in keys_to_delete.iter().filter(|key| {
            key[root.len()..]
                .split_once('/')
                .is_some_and(|(_, suffix)| suffix == CLAIM)
        }) {
            let Some(release) = claim.strip_suffix(CLAIM) else {
                continue;
            };
            let manifest = format!("{release}manifest.json");
            if self
                .storage
                .head(&manifest)
                .await
                .map_err(deploy_error)?
                .is_none()
            {
                return Err(DeployError::Conflict);
            }
        }
        self.storage
            .delete_many(&keys_to_delete)
            .await
            .map_err(deploy_error)
    }
}

fn deploy_error(error: S3Error) -> DeployError {
    match error {
        S3Error::InvalidConfiguration | S3Error::InvalidKey => DeployError::InvalidRequest,
        S3Error::Conflict => DeployError::Conflict,
        S3Error::Unavailable => DeployError::Unavailable,
    }
}

/// Resolve the explicit content type or select one from the file extension.
pub fn content_type_for(path: &str, given: Option<&str>) -> String {
    if let Some(value) = given
        .map(|value| {
            value.trim_matches(|character: char| {
                character == '\u{feff}' || (character != '\u{85}' && character.is_whitespace())
            })
        })
        .filter(|value| !value.is_empty())
    {
        return value.to_owned();
    }
    let filename = path.rsplit('/').next().unwrap_or_default();
    let extension = filename
        .rsplit_once('.')
        .filter(|(stem, _)| !stem.is_empty())
        .map_or_else(String::new, |(_, extension)| extension.to_ascii_lowercase());
    match extension.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "webmanifest" => "application/manifest+json",
        "map" => "application/json",
        "xml" => "application/xml",
        "rss" => "application/rss+xml",
        "atom" => "application/atom+xml",
        "txt" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "eot" => "application/vnd.ms-fontobject",
        "wasm" => "application/wasm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
    .to_owned()
}
