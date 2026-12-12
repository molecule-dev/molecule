//! Provider-neutral code sandbox lifecycle, capabilities, and passive inventory contracts.

use std::{collections::BTreeMap, error::Error, fmt, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::{
    bond::{AlreadyBonded, Category, MissingBond, Registry},
    http::HttpError,
    i18n::{TranslateOptions, translate},
    secrets::SecretValue,
    timestamp::{serialize_iso_millis, serialize_optional_iso_millis},
};

/// Application category for passive sandbox inventory providers.
pub const SANDBOX_INVENTORY: Category<dyn SandboxInventory> = Category::new("code-sandbox");

/// Application category for full code sandbox lifecycle providers (singleton and named slots).
pub const CODE_SANDBOX: Category<dyn SandboxProvider> = Category::new("code-sandbox");

/// Error returned when a required code sandbox provider bond is missing.
#[derive(Debug)]
pub struct ProviderNotConfigured {
    message: String,
    cause: MissingBond,
}

impl ProviderNotConfigured {
    pub fn cause(&self) -> &MissingBond {
        &self.cause
    }
}

impl fmt::Display for ProviderNotConfigured {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(&self.message)
    }
}

impl Error for ProviderNotConfigured {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        Some(&self.cause)
    }
}

/// Register a code sandbox provider on the singleton slot or an explicit named slot.
///
/// Unlike AI providers, named sandbox providers never auto-promote to the singleton slot.
pub fn set_provider(
    registry: &Registry,
    provider: Arc<dyn SandboxProvider>,
    name: Option<&str>,
) -> Result<(), AlreadyBonded> {
    match name {
        Some(slot) => registry
            .register_named(CODE_SANDBOX, slot, provider)
            .map(|_| ()),
        None => registry.register(CODE_SANDBOX, provider).map(|_| ()),
    }
}

/// Retrieve the bonded sandbox provider for the singleton slot or an exact named slot.
///
/// Missing named slots never fall back to the singleton provider.
pub fn get_provider(registry: &Registry, name: Option<&str>) -> Option<Arc<dyn SandboxProvider>> {
    match name {
        Some(slot) => registry.get_named(CODE_SANDBOX, slot),
        None => registry.get(CODE_SANDBOX),
    }
}

/// Return whether a sandbox provider is bonded in the singleton slot or the exact named slot.
pub fn has_provider(registry: &Registry, name: Option<&str>) -> bool {
    get_provider(registry, name).is_some()
}

/// Retrieve the bonded sandbox provider or return a localized error identifying the missing slot.
pub fn require_provider(
    registry: &Registry,
    name: Option<&str>,
) -> Result<Arc<dyn SandboxProvider>, ProviderNotConfigured> {
    let resolved = match name {
        Some(slot) => registry.require_named(CODE_SANDBOX, slot),
        None => registry.require(CODE_SANDBOX),
    };
    resolved.map_err(|cause| {
        let base = translate(
            registry,
            "codeSandbox.error.noProvider",
            None,
            TranslateOptions {
                default_value: Some(
                    "Code sandbox provider not configured. Bond a code-sandbox provider first.",
                ),
                ..TranslateOptions::default()
            },
        );
        let message = match name {
            Some(slot) => format!("{base} (named provider: '{slot}')"),
            None => base,
        };
        ProviderNotConfigured { message, cause }
    })
}

/// Scoped accessor for code sandbox bonds in one application registry.
pub struct CodeSandboxClient<'a>(&'a Registry);

impl<'a> CodeSandboxClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(CODE_SANDBOX);
        Self(registry)
    }

    pub fn set_provider(
        &self,
        provider: Arc<dyn SandboxProvider>,
        name: Option<&str>,
    ) -> Result<(), AlreadyBonded> {
        set_provider(self.0, provider, name)
    }

    pub fn get_provider(&self, name: Option<&str>) -> Option<Arc<dyn SandboxProvider>> {
        get_provider(self.0, name)
    }

    pub fn has_provider(&self, name: Option<&str>) -> bool {
        has_provider(self.0, name)
    }

    pub fn require_provider(
        &self,
        name: Option<&str>,
    ) -> Result<Arc<dyn SandboxProvider>, ProviderNotConfigured> {
        require_provider(self.0, name)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Creating,
    Running,
    Sleeping,
    Stopped,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CpuKind {
    Shared,
    Performance,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RestartPolicy {
    No,
    OnFailure,
    Always,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SandboxIdleAction {
    Off,
    Stop,
    Suspend,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxResources {
    pub cpu: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_kind: Option<CpuKind>,
    #[serde(rename = "memoryMB")]
    pub memory_mb: u64,
    #[serde(rename = "diskMB")]
    pub disk_mb: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pids_limit: Option<u32>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxResourcesPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_kind: Option<CpuKind>,
    #[serde(rename = "memoryMB", default, skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<u64>,
    #[serde(rename = "diskMB", default, skip_serializing_if = "Option::is_none")]
    pub disk_mb: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pids_limit: Option<u32>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxConfig {
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume_mount_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publish_ports: Option<Vec<u16>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restart_policy: Option<RestartPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub self_delivered_env: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_action: Option<SandboxIdleAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resources: Option<SandboxResources>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySize {
    pub cols: u16,
    pub rows: u16,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnOptions {
    #[serde(flatten)]
    pub exec: ExecOptions,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pty: Option<PtySize>,
}

pub type OutputCallback = Arc<dyn Fn(&str) + Send + Sync>;
pub type CloseCallback = Arc<dyn Fn(i32) + Send + Sync>;
pub type FileChangeCallback = Arc<dyn Fn(&FileChangeEvent) + Send + Sync>;

/// Interactive running command handle inside a sandbox.
pub trait SpawnHandle: Send + Sync {
    fn write(&self, data: &str) -> Result<(), SandboxError>;
    fn on_stdout(&self, callback: OutputCallback);
    fn on_stderr(&self, callback: OutputCallback);
    fn on_close(&self, callback: CloseCallback);
    fn kill(&self) -> Result<(), SandboxError>;
    fn resize(&self, _size: PtySize) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DirEntryType {
    File,
    Directory,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub entry_type: DirEntryType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symlink_target: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FileChangeType {
    Create,
    Modify,
    Delete,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeEvent {
    #[serde(rename = "type")]
    pub change_type: FileChangeType,
    pub path: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HibernationOutcome {
    pub processes_preserved: bool,
    pub mechanism: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxArchiveExportOptions {
    pub max_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_archive_bytes: Option<u64>,
    pub timeout_ms: u64,
}

/// Short-lived pre-signed archive download handle that must be disposed after transfer.
#[async_trait]
pub trait SandboxArchiveDownload: Send + Sync {
    fn url(&self) -> &SecretValue;
    fn expires_at(&self) -> i64;
    async fn dispose(&self) -> Result<(), SandboxError>;
}

#[derive(Clone, Debug)]
pub struct SandboxDirectTransferOptions {
    pub max_bytes: u64,
    pub max_archive_bytes: Option<u64>,
    pub timeout_ms: u64,
    pub cancellation: CancellationToken,
    pub after_extract: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EgressFilterState {
    Filtered,
    Open,
    Inconclusive,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EgressVerdict {
    pub state: EgressFilterState,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxTemplate {
    pub id: String,
    #[serde(rename = "ref")]
    pub template_ref: String,
    #[serde(serialize_with = "serialize_iso_millis")]
    pub created_at: DateTime<Utc>,
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub in_use: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitTemplateOptions {
    pub sandbox_id: String,
    pub template_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListTemplatesOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id_prefix: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VolumeInfo {
    pub name: String,
    pub attached: bool,
    #[serde(serialize_with = "serialize_optional_iso_millis")]
    pub created_at: Option<DateTime<Utc>>,
    pub size_bytes: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListVolumesOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attached: Option<bool>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxHeadroom {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inodes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_bytes: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxCapacity {
    pub admits: Option<bool>,
    pub detail: String,
    pub headroom: SandboxHeadroom,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductionHostingCapabilities {
    pub long_lived: bool,
    pub routable: bool,
}

impl ProductionHostingCapabilities {
    /// Return whether the provider satisfies both long-lived and routable production requirements.
    pub fn can_host_production(self) -> bool {
        self.long_lived && self.routable
    }
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivateOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_for_ready_ms: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Port {
    pub sandbox_port: u16,
    pub host: String,
    pub port: u16,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Descriptor {
    pub id: String,
    pub project_id: Option<String>,
    pub status: Status,
    pub labels: BTreeMap<String, String>,
    #[serde(serialize_with = "serialize_optional_iso_millis")]
    pub created_at: Option<DateTime<Utc>>,
    #[serde(serialize_with = "serialize_optional_iso_millis")]
    pub started_at: Option<DateTime<Utc>>,
    pub template_ref: Option<String>,
    pub volume_name: Option<String>,
    pub ports: Vec<Port>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statuses: Option<Vec<Status>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

impl Query {
    pub fn matches(&self, sandbox: &Descriptor) -> bool {
        self.statuses
            .as_ref()
            .is_none_or(|states| states.contains(&sandbox.status))
            && self
                .project_id
                .as_ref()
                .is_none_or(|id| sandbox.project_id.as_ref() == Some(id))
            && self
                .labels
                .iter()
                .all(|(key, value)| sandbox.labels.get(key) == Some(value))
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SandboxError {
    MissingCredential,
    InvalidConfiguration,
    MissingVolumeMount,
    RepeatedPage,
    Transport(HttpError),
    Unsupported,
    NotFound,
    Timeout,
    ExecutionFailed(String),
    Io(String),
}

impl SandboxError {
    pub fn is_unsupported(&self) -> bool {
        matches!(self, Self::Unsupported)
    }
}

impl From<HttpError> for SandboxError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

impl fmt::Display for SandboxError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingCredential => out.write_str("Sandbox provider API key is required."),
            Self::InvalidConfiguration => out.write_str("Invalid sandbox configuration."),
            Self::MissingVolumeMount => {
                out.write_str("An explicit mount path is required for a sandbox volume.")
            }
            Self::RepeatedPage => {
                out.write_str("The provider returned a repeated sandbox inventory cursor.")
            }
            Self::Transport(error) => error.fmt(out),
            Self::Unsupported => {
                out.write_str("Sandbox provider does not support this capability.")
            }
            Self::NotFound => out.write_str("Sandbox resource was not found."),
            Self::Timeout => out.write_str("Sandbox operation timed out."),
            Self::ExecutionFailed(message) | Self::Io(message) => out.write_str(message),
        }
    }
}

impl Error for SandboxError {}

/// Optional sandbox instance capabilities for runtime feature detection.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SandboxCapability {
    Spawn,
    ReadFileBytes,
    WriteFileBytes,
    Hibernate,
    Resume,
    SetResources,
    SetIdleAction,
    ExportFiles,
    ExportArchive,
    ImportFilesFrom,
    ImportFiles,
    ApplyNetwork,
    KeepAlive,
}

/// Optional provider-level capabilities for runtime feature detection.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProviderCapability {
    Activate,
    ReadOnly,
    CreateVolume,
    RemoveVolume,
    VolumeExists,
    ListVolumes,
    CommitTemplate,
    GetTemplate,
    ListTemplates,
    RemoveTemplate,
    PublishTemplate,
    FetchTemplate,
    Describe,
    Find,
    Capacity,
    VerifyEgress,
}

/// Running or stopped code sandbox instance.
#[async_trait]
pub trait Sandbox: Send + Sync {
    fn id(&self) -> &str;
    fn status(&self) -> Status;
    fn preview_url(&self) -> Option<String> {
        None
    }

    async fn start(&self) -> Result<(), SandboxError>;
    async fn stop(&self) -> Result<(), SandboxError>;
    async fn sleep(&self) -> Result<(), SandboxError>;
    async fn wake(&self) -> Result<(), SandboxError>;

    async fn exec(
        &self,
        command: &str,
        opts: Option<ExecOptions>,
    ) -> Result<ExecResult, SandboxError>;

    async fn read_file(&self, path: &str) -> Result<String, SandboxError>;
    async fn write_file(&self, path: &str, content: &str) -> Result<(), SandboxError>;
    async fn read_dir(&self, path: &str) -> Result<Vec<DirEntry>, SandboxError>;
    async fn delete_file(&self, path: &str) -> Result<(), SandboxError>;

    fn get_preview_url(&self, port: Option<u16>) -> Option<String>;
    fn on_file_change(&self, callback: FileChangeCallback);

    fn supports(&self, _capability: SandboxCapability) -> bool {
        false
    }

    async fn spawn(
        &self,
        _command: &str,
        _opts: Option<SpawnOptions>,
    ) -> Result<Arc<dyn SpawnHandle>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn read_file_bytes(&self, _path: &str) -> Result<Vec<u8>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn write_file_bytes(&self, _path: &str, _content: &[u8]) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn hibernate(&self) -> Result<HibernationOutcome, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn resume(&self) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn set_resources(&self, _resources: SandboxResourcesPatch) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn set_idle_action(&self, _action: SandboxIdleAction) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn export_files(
        &self,
        _opts: &SandboxArchiveExportOptions,
    ) -> Result<Vec<u8>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn export_archive(
        &self,
        _opts: &SandboxArchiveExportOptions,
    ) -> Result<Arc<dyn SandboxArchiveDownload>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn import_files_from(
        &self,
        _source_url: &SecretValue,
        _opts: &SandboxDirectTransferOptions,
    ) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn import_files(
        &self,
        _archive: &[u8],
        _opts: &SandboxDirectTransferOptions,
    ) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn apply_network(&self, _allow_out: &[String]) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn keep_alive(&self, _timeout: std::time::Duration) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }
}

/// Swappable code sandbox provider covering lifecycle, volumes, templates, and reconciliation.
#[async_trait]
pub trait SandboxProvider: Send + Sync {
    fn name(&self) -> &str;

    async fn create(&self, config: SandboxConfig) -> Result<Arc<dyn Sandbox>, SandboxError>;
    async fn get(&self, id: &str) -> Result<Option<Arc<dyn Sandbox>>, SandboxError>;
    async fn list(&self, user_id: &str) -> Result<Vec<Arc<dyn Sandbox>>, SandboxError>;
    async fn destroy(&self, id: &str) -> Result<(), SandboxError>;

    fn hosting_capabilities(&self) -> Option<ProductionHostingCapabilities> {
        None
    }

    fn default_idle_action(&self) -> Option<SandboxIdleAction> {
        None
    }

    fn supports(&self, _capability: ProviderCapability) -> bool {
        false
    }

    async fn activate(
        &self,
        _id: &str,
        _opts: Option<ActivateOptions>,
    ) -> Result<Arc<dyn Sandbox>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn read_only(&self, _id: &str) -> Result<Option<Arc<dyn Sandbox>>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn create_volume(&self, _name: &str) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn remove_volume(&self, _name: &str) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn volume_exists(&self, _name: &str) -> Result<bool, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn list_volumes(
        &self,
        _opts: Option<ListVolumesOptions>,
    ) -> Result<Vec<VolumeInfo>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn commit_template(
        &self,
        _opts: CommitTemplateOptions,
    ) -> Result<SandboxTemplate, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn get_template(&self, _id: &str) -> Result<Option<SandboxTemplate>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn list_templates(
        &self,
        _opts: Option<ListTemplatesOptions>,
    ) -> Result<Vec<SandboxTemplate>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn remove_template(&self, _id: &str) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn publish_template(&self, _id: &str, _remote_ref: &str) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn fetch_template(
        &self,
        _id: &str,
        _remote_ref: &str,
    ) -> Result<SandboxTemplate, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn describe(&self, _id: &str) -> Result<Option<Descriptor>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn find(&self, _query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn capacity(&self) -> Result<SandboxCapacity, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn verify_egress(&self) -> Result<EgressVerdict, SandboxError> {
        Err(SandboxError::Unsupported)
    }
}

#[async_trait]
pub trait SandboxInventory: Send + Sync {
    fn name(&self) -> &'static str;
    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError>;
    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError>;
}
