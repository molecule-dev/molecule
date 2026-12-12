//! Verified archive artifacts and named capture providers for external state.

use std::{collections::BTreeMap, fmt, path::PathBuf, sync::Arc};

use async_trait::async_trait;
use serde::{Deserialize, Serialize, ser::SerializeStruct};
use serde_json::Number;

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};

pub const ARCHIVE_FORMAT_VERSION: u32 = 3;
pub const PROJECT_ARCHIVE: Category<dyn ArchiveProvider> = Category::new("project-archive");
pub const EXTERNAL_STATE: Category<dyn ExternalStateProvider> =
    Category::new("project-archive-external-state");

pub type Metadata = BTreeMap<String, String>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    InvalidInput,
    UnsafePath,
    DuplicatePath,
    MissingPart,
    SizeLimit,
    UnsupportedFormat,
    InvalidArtifact,
    MissingArtifact,
    Unavailable,
}

impl fmt::Display for Error {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str(match self {
            Self::InvalidInput => "invalid project archive request",
            Self::UnsafePath => "unsafe or noncanonical project archive path",
            Self::DuplicatePath => "project archive paths would collide on restore",
            Self::MissingPart => "project archive does not contain a required part",
            Self::SizeLimit => "project archive exceeded its size limit",
            Self::UnsupportedFormat => "unsupported project archive format",
            Self::InvalidArtifact => "invalid or inconsistent project archive artifact",
            Self::MissingArtifact => "project archive artifact does not exist",
            Self::Unavailable => "project archive storage or external state is unavailable",
        })
    }
}

impl std::error::Error for Error {}

#[derive(Clone)]
pub struct Part {
    pub path: String,
    pub content: Vec<u8>,
    pub mode: Option<u32>,
    pub kind: Option<String>,
    pub meta: Option<Metadata>,
}

pub struct ArchiveInput {
    pub project_id: String,
    pub parts: Vec<Part>,
    pub metadata: Option<Metadata>,
    pub min_parts: Option<usize>,
    pub required_paths: Vec<String>,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Manifest {
    pub format_version: u32,
    pub project_id: String,
    pub created_at: String,
    pub parts: Parts,
    pub entries: Vec<Entry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Metadata>,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Parts {
    pub count: u64,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub path: String,
    pub bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<Metadata>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Verification {
    pub downloaded: bool,
    pub checksum_matched: bool,
    pub manifest_parsed: bool,
    pub entries_matched: bool,
    pub digest_matched: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Verification {
    pub fn is_complete(&self) -> bool {
        self.downloaded
            && self.checksum_matched
            && self.manifest_parsed
            && self.entries_matched
            && self.digest_matched
            && self.error.is_none()
    }
}

pub struct ArchiveResult {
    pub project_id: String,
    pub storage_id: String,
    pub manifest: Manifest,
    pub bytes: u64,
    pub verification: Verification,
    pub orphan_cleanup: Option<OrphanCleanup>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct OrphanCleanup {
    pub attempted: bool,
    pub deleted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ArchiveResult {
    pub fn verified(&self) -> bool {
        self.verification.is_complete()
    }
}

impl Serialize for ArchiveResult {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut state = serializer.serialize_struct(
            "ArchiveResult",
            6 + usize::from(self.orphan_cleanup.is_some()),
        )?;
        state.serialize_field("projectId", &self.project_id)?;
        state.serialize_field("storageId", &self.storage_id)?;
        state.serialize_field("manifest", &self.manifest)?;
        state.serialize_field("bytes", &self.bytes)?;
        state.serialize_field("verified", &self.verified())?;
        state.serialize_field("verification", &self.verification)?;
        if let Some(report) = &self.orphan_cleanup {
            state.serialize_field("orphanCleanup", report)?;
        }
        state.end()
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreInput {
    pub project_id: String,
    pub storage_id: String,
}

pub struct RestoreResult {
    pub project_id: String,
    pub manifest: Manifest,
    pub parts: Vec<Part>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub project_id: String,
    pub storage_id: String,
    pub archived_at: String,
    pub bytes: u64,
    pub manifest: Manifest,
}

#[async_trait]
pub trait ArchiveProvider: Send + Sync {
    async fn archive(&self, input: ArchiveInput) -> Result<ArchiveResult, Error>;
    async fn restore(&self, input: RestoreInput) -> Result<RestoreResult, Error>;
    async fn status(&self, storage_id: &str) -> Result<Option<Status>, Error>;
    async fn remove(&self, storage_id: &str) -> Result<(), Error>;
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Detail {
    Text(String),
    Number(Number),
    Boolean(bool),
    Null,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct ExternalRecord {
    pub kind: String,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<BTreeMap<String, Detail>>,
}

#[derive(Default)]
pub struct ExternalCapture {
    pub parts: Vec<Part>,
    pub records: Vec<ExternalRecord>,
}

pub struct CaptureInput<'a> {
    pub project_id: &'a str,
    pub work_dir: &'a std::path::Path,
}

pub type PartResolver<'a> = dyn Fn(&str) -> Result<PathBuf, Error> + Send + Sync + 'a;

pub struct ExternalRestore<'a> {
    pub project_id: &'a str,
    pub records: &'a [ExternalRecord],
    pub part_path: &'a PartResolver<'a>,
}

#[async_trait]
pub trait ExternalStateProvider: Send + Sync {
    fn kind(&self) -> &str;
    async fn capture(&self, input: CaptureInput<'_>) -> Result<ExternalCapture, Error>;
    async fn restore(&self, input: ExternalRestore<'_>) -> Result<(), Error>;
}

pub fn provider(registry: &Registry) -> Result<Arc<dyn ArchiveProvider>, MissingBond> {
    registry.require(PROJECT_ARCHIVE)
}

/// Record that an application using project archives requires a provider.
pub fn expect_provider(registry: &Registry) {
    registry.expect_bond(PROJECT_ARCHIVE);
}

pub fn set_provider(
    registry: &Registry,
    provider: Arc<dyn ArchiveProvider>,
) -> Result<(), AlreadyBonded> {
    expect_provider(registry);
    registry.register(PROJECT_ARCHIVE, provider).map(|_| ())
}

pub fn get_provider(registry: &Registry) -> Option<Arc<dyn ArchiveProvider>> {
    registry.get(PROJECT_ARCHIVE)
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.is_bonded(PROJECT_ARCHIVE)
}

#[derive(Debug)]
pub struct MissingArchiveProvider(MissingBond);

impl fmt::Display for MissingArchiveProvider {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str(
            "ProjectArchive provider not configured. Bond a project-archive provider first.",
        )
    }
}

impl std::error::Error for MissingArchiveProvider {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

pub fn require_provider(
    registry: &Registry,
) -> Result<Arc<dyn ArchiveProvider>, MissingArchiveProvider> {
    expect_provider(registry);
    provider(registry).map_err(MissingArchiveProvider)
}

pub fn set_external_provider(
    registry: &Registry,
    provider: Arc<dyn ExternalStateProvider>,
) -> Result<(), AlreadyBonded> {
    registry
        .register_named(EXTERNAL_STATE, provider.kind().to_owned(), provider)
        .map(|_| ())
}

pub fn bond_external(registry: &Registry, provider: Arc<dyn ExternalStateProvider>) {
    registry.bond_named(EXTERNAL_STATE, provider.kind().to_owned(), provider);
}

pub fn external(
    registry: &Registry,
    kind: &str,
) -> Result<Arc<dyn ExternalStateProvider>, MissingBond> {
    registry.require_named(EXTERNAL_STATE, kind)
}

pub fn external_providers(registry: &Registry) -> Vec<(String, Arc<dyn ExternalStateProvider>)> {
    registry.named_in_order(EXTERNAL_STATE)
}

pub fn get_external_provider(
    registry: &Registry,
    kind: &str,
) -> Option<Arc<dyn ExternalStateProvider>> {
    registry.get_named(EXTERNAL_STATE, kind)
}

pub fn has_external_providers(registry: &Registry) -> bool {
    !external_providers(registry).is_empty()
}
