//! Portable deployment requests and immutable static-site manifests.

mod progress;

pub use progress::{DeployContext, Phase, Progress};

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use bytes::Bytes;
use indexmap::IndexMap;
use serde::{Deserialize, Deserializer, Serialize};
use tokio_util::sync::CancellationToken;

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};

/// Deploy targets can be registered by name to support more than one host.
pub const DEPLOY_TARGET: Category<dyn DeployTarget> = Category::new("deploy-target");

/// Targets are selected by name within the application that owns the deployment.
pub struct DeployTargets<'a>(&'a Registry);

impl<'a> DeployTargets<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        Self(registry)
    }

    pub fn set_provider(
        &self,
        name: &str,
        provider: Arc<dyn DeployTarget>,
    ) -> Result<(), AlreadyBonded> {
        self.0
            .register_named(DEPLOY_TARGET, name, provider)
            .map(|_| ())
    }

    pub fn provider(&self, name: &str) -> Option<Arc<dyn DeployTarget>> {
        self.0.get_named(DEPLOY_TARGET, name)
    }

    pub fn has_provider(&self, name: &str) -> bool {
        self.0.is_named_bonded(DEPLOY_TARGET, name)
    }

    pub fn require_provider(
        &self,
        name: &str,
    ) -> Result<Arc<dyn DeployTarget>, MissingDeployTarget> {
        self.0
            .require_named(DEPLOY_TARGET, name)
            .map_err(MissingDeployTarget)
    }

    /// Named targets in registration order.
    pub fn list_providers(&self) -> IndexMap<String, Arc<dyn DeployTarget>> {
        self.0.named_in_order(DEPLOY_TARGET).into_iter().collect()
    }
}

#[derive(Debug)]
pub struct MissingDeployTarget(MissingBond);

impl fmt::Display for MissingDeployTarget {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        let name = self.0.name.as_deref().unwrap_or_default();
        write!(
            output,
            "No deploy target is bonded as '{name}'. Bond one with setProvider('{name}', provider)."
        )
    }
}

impl std::error::Error for MissingDeployTarget {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

/// A site or release identifier that can be used as one object-key segment.
#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(try_from = "String")]
pub struct Id(String);

impl Id {
    /// Validate a site or release identifier.
    pub fn new(value: impl Into<String>) -> Result<Self, DeployError> {
        let value = value.into();
        if value.is_empty()
            || value.len() > 128
            || !value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        {
            return Err(DeployError::InvalidRequest);
        }
        Ok(Self(value))
    }

    /// Borrow the identifier for an object key or URL segment.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for Id {
    type Error = DeployError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

/// A site-relative file path with a leading slash and no directory traversal.
#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(try_from = "String")]
pub struct SitePath(String);

impl SitePath {
    /// Validate a file path without normalizing its segments.
    pub fn new(value: impl Into<String>) -> Result<Self, DeployError> {
        let value = value.into();
        let path = value.strip_prefix('/').ok_or(DeployError::InvalidRequest)?;
        if value.encode_utf16().count() > 800
            || value.contains('\\')
            || value
                .chars()
                .any(|character| character <= '\u{001f}' || character == '\u{007f}')
            || path
                .split('/')
                .any(|segment| matches!(segment, "" | "." | ".."))
        {
            return Err(DeployError::InvalidRequest);
        }
        Ok(Self(value))
    }

    /// Borrow the site-relative path including its leading slash.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for SitePath {
    type Error = DeployError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

/// An exact file from the built site's output directory.
pub struct File {
    pub path: SitePath,
    pub body: Bytes,
    pub content_type: Option<String>,
}

/// The response strategy for a path absent from the static build.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UnmatchedPaths {
    ServeIndex,
    NotFound,
}

/// The configured base path and missing-path response.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Routing {
    #[serde(default, deserialize_with = "deserialize_base_path")]
    pub base_path: Option<SitePath>,
    pub unmatched_paths: UnmatchedPaths,
}

fn deserialize_base_path<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<SitePath>, D::Error> {
    let Some(input) = Option::<String>::deserialize(deserializer)? else {
        return Ok(None);
    };
    let path = input
        .trim_matches(|character: char| {
            character == '\u{feff}' || (character != '\u{0085}' && character.is_whitespace())
        })
        .trim_end_matches('/');
    if path.is_empty() {
        return Ok(None);
    }
    SitePath::new(path)
        .map(Some)
        .map_err(serde::de::Error::custom)
}

/// How a published release reaches the edge that serves it.
#[derive(Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Origin {
    HttpUpstream {
        url: String,
    },
    StaticFiles {
        files_base_url: String,
        manifest_url: String,
    },
}

/// Type of application supported by a deploy target.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Hosts {
    StaticFiles,
    AppServer,
}

/// A deploy call owns its artifact selection and has a cooperative cancellation token.
pub struct Request<'a> {
    pub site_id: &'a Id,
    pub release_id: &'a Id,
    pub files: &'a [File],
    pub routing: Routing,
    pub cancel: CancellationToken,
}

/// A release whose files and manifest are available to be served.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    pub target: String,
    pub site_id: Id,
    pub release_id: Id,
    pub origin: Origin,
    pub url: Option<String>,
    pub routing: Routing,
    pub file_count: usize,
    pub bytes: u64,
}

/// Metadata about one file in a published static release.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestFile {
    pub content_type: String,
    pub size: u64,
    pub etag: String,
}

/// Static manifest formats understood by the runtime.
#[derive(Debug, Deserialize, Serialize)]
pub enum ManifestFormat {
    #[serde(rename = "molecule-static-site/1")]
    V1,
}

/// The complete routing and file inventory of one static release.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub format: ManifestFormat,
    pub site_id: Id,
    pub release_id: Id,
    pub published_at: String,
    pub routing: Routing,
    pub files: BTreeMap<SitePath, ManifestFile>,
}

/// Safe deployment errors with distinct cancellation and overwrite outcomes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeployError {
    InvalidRequest,
    Cancelled,
    Conflict,
    Unavailable,
    CleanupFailed,
}

impl fmt::Display for DeployError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidRequest => "invalid deployment request",
            Self::Cancelled => "deployment cancelled",
            Self::Conflict => "release already published or being published",
            Self::Unavailable => "deployment target unavailable",
            Self::CleanupFailed => "partial release cleanup failed",
        })
    }
}

impl std::error::Error for DeployError {}

/// A swappable target that publishes once a release is completely available.
#[async_trait]
pub trait DeployTarget: Send + Sync {
    fn name(&self) -> &str;
    fn hosts(&self) -> Hosts;
    async fn deploy(&self, request: Request<'_>) -> Result<Release, DeployError>;
    async fn deploy_with_context(
        &self,
        request: Request<'_>,
        context: DeployContext<'_>,
    ) -> Result<Release, DeployError> {
        if request.cancel.is_cancelled() {
            return Err(DeployError::Cancelled);
        }
        context.report_phase(Phase::Publishing);
        self.deploy(request).await
    }
    async fn remove(&self, site: &Id, keep_release_ids: &[Id]) -> Result<(), DeployError>;
}
