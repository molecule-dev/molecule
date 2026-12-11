//! Fly.io Machines code-sandbox provider, lifecycle control plane, and scoped inventory.

pub mod egress;
pub mod exec;
pub mod flycast;
pub mod ids;
pub mod lifecycle;
pub mod storage;
pub mod templates;
pub mod utilities;

use std::{
    collections::{BTreeMap, HashSet},
    fmt,
    sync::{Arc, RwLock},
    time::Duration,
};

use async_trait::async_trait;
use http::{Method, StatusCode, header};
use molecule_api::{
    code_sandbox::{
        ActivateOptions, CommitTemplateOptions, CpuKind, Descriptor, DirEntry, DirEntryType,
        EgressFilterState, EgressVerdict, ExecOptions, ExecResult, FileChangeCallback,
        ListTemplatesOptions, ProductionHostingCapabilities, ProviderCapability, Query,
        RestartPolicy, Sandbox, SandboxArchiveExportOptions, SandboxCapability, SandboxConfig,
        SandboxDirectTransferOptions, SandboxError, SandboxIdleAction, SandboxInventory,
        SandboxProvider, SandboxTemplate, Status,
    },
    http::HttpError,
    secrets::{Definition, Definitions, SecretValue},
};
use molecule_api_http::{ServiceClient, ai_transport::secure_endpoint, body, send};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json as json_value};
use tokio::{
    sync::Mutex,
    time::{Instant, sleep, sleep_until},
};
use url::Url;

use crate::{
    egress::{
        DEFAULT_EGRESS_POLICY_NAME, DEFAULT_EGRESS_PROBE_TARGETS, EgressProbeContext,
        FlyNetworkPolicy, FlyNetworkPolicyPort, FlyNetworkPolicyRule, FlyNetworkPolicySelector,
        build_egress_probe_command, extract_policy_id, extract_policy_ports,
        parse_egress_allowed_ports, parse_egress_probe_target_entries, parse_egress_probe_targets,
        verdict_for_probe_exit,
    },
    exec::{FlyExecResponse, RawExec, exec_command, is_transient_exec_precondition},
    flycast::{
        DEFAULT_PRIVATE_IP_TYPE, FlyPrivateService, PRIVATE_ROUTES_METADATA_SUFFIX,
        assert_private_routes_for_env, decode_private_routes, encode_private_routes,
        merge_egress_ports, parse_private_services,
    },
    ids::{
        app_name_for_project, map_machine_state, parse_sandbox_id, to_sandbox_id,
        workspace_volume_name,
    },
    lifecycle::{
        FlyCreateAttempt, FlyCreateAttemptJournal, FlyCreateAttemptState,
        FlyCreateReconcileSummary, ReconcileCreateAttemptsOptions,
    },
    storage::{ObjectStore, S3ObjectStore, S3StoreConfig},
    templates::{
        DEFAULT_PRESIGN_EXPIRY_SECONDS, DEFAULT_TRANSFER_TIMEOUT_MS, MAX_ARCHIVE_BYTES,
        archive_key, build_restore_command, commit_template_impl, get_template_impl,
        get_template_manifest, lease_key, list_templates_impl, next_lease_id, remove_template_impl,
    },
    utilities::{base64_decode, base64_encode, shell_quote},
};

/// Default Fly Machines REST API base URL.
pub const DEFAULT_API_URL: &str = "https://api.machines.dev/v1";

/// Default OCI image pulled by Fly Machines.
pub const DEFAULT_IMAGE: &str = "registry.fly.io/molecule-sandbox:latest";

/// Default Fly placement region (`FLY_REGION` is intentionally ignored for tenant placement).
pub const DEFAULT_REGION: &str = "iad";

/// Default per-project Fly app name prefix.
pub const DEFAULT_APP_PREFIX: &str = "mol-sandbox";

/// Default Machine metadata prefix owned by this provider.
pub const DEFAULT_METADATA_PREFIX: &str = "molecule-sandbox";

/// Default internal preview port (Vite dev server).
pub const DEFAULT_PREVIEW_PORT: u16 = 5173;

/// Default preview URL template supporting `{app}`, `{machineId}`, and `{port}`.
pub const DEFAULT_PREVIEW_URL_TEMPLATE: &str = "https://{app}.fly.dev";

/// Default mounted volume size in whole GB when `resources.disk_mb` is unset.
pub const DEFAULT_VOLUME_GB: u64 = 10;

/// Default total wait budget (seconds) for a Machine to reach `started`.
pub const DEFAULT_START_TIMEOUT_SECONDS: u64 = 180;

/// Upper bound on `Retry-After`-derived backoff delay (ms).
pub const MAX_RETRY_DELAY_MS: u64 = 10_000;

/// Default per-request retry attempts for retryable Fly API failures (`429` / `5xx` / transport).
pub const DEFAULT_MAX_ATTEMPTS: usize = 4;

const MAX_APPS: usize = 200;
const REQUEST_GAP: Duration = Duration::from_millis(225);
const WORKSPACE_PATH: &str = "/workspace";
const FILE_OP_TIMEOUT_MS: u64 = 30_000;
const WRITE_CHUNK_BASE64: usize = 12_000;
const MAX_WAIT_SECONDS: u64 = 60;
const LIST_PAGE_SIZE: usize = 200;
const LIST_MAX_PAGES: usize = 50;
const MACHINE_CREATE_ATTEMPTS: usize = 6;
const EXEC_PRECONDITION_ATTEMPTS: usize = 4;
const EXEC_PRECONDITION_BACKOFF_MS: [u64; 3] = [1_000, 3_000, 7_000];
const PROBE_MEMORY_MB: u64 = 256;
const PROBE_LIFETIME_SECONDS: u64 = 300;
const DEFAULT_PROBE_TIMEOUT_MS: u64 = 3_000;
const PROBE_EXEC_HEADROOM_SECONDS: u64 = 10;

/// Returns whether a Fly Machines API HTTP status (or `0` for transport failure) is retryable.
pub fn is_retryable_status(status: u16) -> bool {
    status == 0 || status == 429 || status >= 500
}

/// Computes the backoff delay for 1-based failed `attempt`, honoring numeric `Retry-After` headers
/// capped at [`MAX_RETRY_DELAY_MS`].
pub fn retry_delay(attempt: usize, retry_after: Option<&str>) -> Duration {
    retry_delay_with_base(attempt, retry_after, Duration::from_secs(1))
}

fn retry_delay_with_base(attempt: usize, retry_after: Option<&str>, base: Duration) -> Duration {
    if let Some(raw) = retry_after
        && let Ok(seconds) = raw.trim().parse::<f64>()
        && seconds.is_finite()
        && seconds >= 0.0
    {
        let ms = ((seconds * 1000.0).round() as u64).min(MAX_RETRY_DELAY_MS);
        return Duration::from_millis(ms);
    }
    let shift = attempt.saturating_sub(1).min(10) as u32;
    let base_ms = base.as_millis() as u64;
    let computed = base_ms.saturating_mul(1u64 << shift);
    Duration::from_millis(computed.min(MAX_RETRY_DELAY_MS))
}

/// Normalizes a Fly Machines API URL, appending `/v1` when no path segment is present.
pub fn normalize_api_url(value: Option<&str>) -> Result<String, SandboxError> {
    let raw = value.map(str::trim).unwrap_or_default();
    if raw.is_empty() {
        return Ok(DEFAULT_API_URL.to_owned());
    }
    let without_slash = raw.trim_end_matches('/');
    let url = Url::parse(without_slash).map_err(|_| SandboxError::InvalidConfiguration)?;
    if url.path().is_empty() || url.path() == "/" {
        Ok(format!("{without_slash}/v1"))
    } else {
        Ok(without_slash.to_owned())
    }
}

/// Whether this provider manages a single shared Fly app or per-project apps under an organization.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Scope {
    App(String),
    Organization { slug: String, app_prefix: String },
}

/// Configuration for [`FlySandbox`].
#[derive(Clone)]
pub struct Config {
    pub endpoint: String,
    pub scope: Scope,
    pub metadata_prefix: String,
    pub timeout: Duration,
    pub region: String,
    pub base_image: String,
    pub default_cpu: u32,
    pub default_cpu_kind: CpuKind,
    pub default_memory_mb: u64,
    pub default_volume_gb: u64,
    pub preview_port: u16,
    pub preview_url_template: String,
    pub public_service: bool,
    pub autostop: SandboxIdleAction,
    pub assign_shared_ipv4: bool,
    pub ip_assignment_type: String,
    pub private_ip_assignment_type: String,
    pub start_timeout_seconds: u64,
    pub egress_allowed_ports: Option<Vec<FlyNetworkPolicyPort>>,
    pub egress_policy_name: String,
    pub private_services: Option<Vec<FlyPrivateService>>,
    pub private_services_by_region: BTreeMap<String, Vec<FlyPrivateService>>,
    pub egress_probe_targets: Option<Vec<String>>,
    pub egress_probe_timeout_ms: u64,
    pub egress_probe_image: Option<String>,
    pub request_gap: Duration,
    pub max_attempts: usize,
    pub retry_base_delay: Duration,
    pub template_store: Option<Arc<dyn ObjectStore>>,
    pub template_presign_expiry_seconds: u64,
    pub template_transfer_timeout_ms: u64,
    pub template_max_archive_bytes: u64,
    pub create_attempt_journal: Option<Arc<dyn FlyCreateAttemptJournal>>,
}

impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("endpoint", &self.endpoint)
            .field("scope", &self.scope)
            .field("region", &self.region)
            .field("base_image", &self.base_image)
            .field("has_template_store", &self.template_store.is_some())
            .field(
                "has_create_attempt_journal",
                &self.create_attempt_journal.is_some(),
            )
            .finish()
    }
}

impl Config {
    /// Creates a shared-app configuration targeting one explicit Fly app.
    pub fn for_app(app: impl Into<String>) -> Self {
        Self {
            endpoint: DEFAULT_API_URL.into(),
            scope: Scope::App(app.into()),
            metadata_prefix: DEFAULT_METADATA_PREFIX.into(),
            timeout: Duration::from_secs(20),
            region: DEFAULT_REGION.into(),
            base_image: DEFAULT_IMAGE.into(),
            default_cpu: 1,
            default_cpu_kind: CpuKind::Shared,
            default_memory_mb: 1024,
            default_volume_gb: DEFAULT_VOLUME_GB,
            preview_port: DEFAULT_PREVIEW_PORT,
            preview_url_template: DEFAULT_PREVIEW_URL_TEMPLATE.into(),
            public_service: true,
            autostop: SandboxIdleAction::Off,
            assign_shared_ipv4: false,
            ip_assignment_type: "shared_v4".into(),
            private_ip_assignment_type: DEFAULT_PRIVATE_IP_TYPE.into(),
            start_timeout_seconds: DEFAULT_START_TIMEOUT_SECONDS,
            egress_allowed_ports: None,
            egress_policy_name: DEFAULT_EGRESS_POLICY_NAME.into(),
            private_services: None,
            private_services_by_region: BTreeMap::new(),
            egress_probe_targets: None,
            egress_probe_timeout_ms: DEFAULT_PROBE_TIMEOUT_MS,
            egress_probe_image: None,
            request_gap: REQUEST_GAP,
            max_attempts: DEFAULT_MAX_ATTEMPTS,
            retry_base_delay: Duration::from_secs(1),
            template_store: None,
            template_presign_expiry_seconds: DEFAULT_PRESIGN_EXPIRY_SECONDS,
            template_transfer_timeout_ms: DEFAULT_TRANSFER_TIMEOUT_MS,
            template_max_archive_bytes: MAX_ARCHIVE_BYTES,
            create_attempt_journal: None,
        }
    }

    /// Creates a per-project configuration under a Fly organization and app prefix.
    pub fn for_org(slug: impl Into<String>, app_prefix: impl Into<String>) -> Self {
        Self {
            scope: Scope::Organization {
                slug: slug.into(),
                app_prefix: app_prefix.into(),
            },
            ..Self::for_app("placeholder")
        }
    }
}

struct FlyInner {
    client: ServiceClient,
    config: Config,
    next_request: Mutex<Instant>,
}

/// Fly.io Machines sandbox provider implementing both [`SandboxInventory`] and [`SandboxProvider`].
#[derive(Clone)]
pub struct FlySandbox {
    inner: Arc<FlyInner>,
}

/// Live handle to one Fly Machine sandbox implementing [`Sandbox`].
pub struct FlyMachineSandbox {
    inner: Arc<FlyInner>,
    id: String,
    app: String,
    machine_id: String,
    status: RwLock<Status>,
}

type RetryFilter = dyn Fn(u16, &str) -> bool + Send + Sync;

struct RequestSpec<'a> {
    method: Method,
    paths: &'a [&'a str],
    query: &'a [(&'a str, &'a str)],
    body: Option<&'a Value>,
    timeout: Option<Duration>,
    attempts: usize,
    null_on_not_found: bool,
    extra_retry_statuses: &'a [u16],
    retry_filter: Option<&'a RetryFilter>,
}

impl<'a> RequestSpec<'a> {
    fn get(paths: &'a [&'a str], query: &'a [(&'a str, &'a str)], attempts: usize) -> Self {
        Self {
            method: Method::GET,
            paths,
            query,
            body: None,
            timeout: None,
            attempts,
            null_on_not_found: false,
            extra_retry_statuses: &[],
            retry_filter: None,
        }
    }
}

#[derive(Debug)]
struct ApiFailure {
    status: u16,
    body: String,
    error: SandboxError,
}

impl FlySandbox {
    /// Registers the Fly.io credential secret definitions (`FLY_API_TOKEN`, `FLY_ACCESS_TOKEN`).
    pub fn register_secrets(definitions: &Definitions) {
        let mut api_token =
            Definition::required("FLY_API_TOKEN", "Fly.io Machines API bearer token");
        api_token.required = false;
        definitions.register(api_token);
        let mut access_token = Definition::required(
            "FLY_ACCESS_TOKEN",
            "Fly.io CLI access token fallback when FLY_API_TOKEN is unset",
        );
        access_token.required = false;
        definitions.register(access_token);
    }

    /// Creates a Fly.io provider from a validated bearer token and configuration.
    pub fn new(token: &SecretValue, config: Config) -> Result<Self, SandboxError> {
        if token.expose().is_empty() {
            return Err(SandboxError::MissingCredential);
        }
        let base = Url::parse(&config.endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        let valid_scope = match &config.scope {
            Scope::App(app) => label(app),
            Scope::Organization { slug, app_prefix } => label(slug) && label(app_prefix),
        };
        if !secure_endpoint(&base)
            || config.timeout.is_zero()
            || !label(&config.metadata_prefix)
            || !valid_scope
            || config.max_attempts == 0
        {
            return Err(SandboxError::InvalidConfiguration);
        }
        if config
            .egress_allowed_ports
            .as_ref()
            .is_some_and(Vec::is_empty)
        {
            return Err(SandboxError::InvalidConfiguration);
        }
        Ok(Self {
            inner: Arc::new(FlyInner {
                client: ServiceClient::new(
                    base.as_str(),
                    Some((header::AUTHORIZATION, format!("Bearer {}", token.expose()))),
                    config.timeout,
                )?,
                config,
                next_request: Mutex::new(Instant::now()),
            }),
        })
    }

    /// Constructs a [`FlySandbox`] from standard `FLY_*` and `SANDBOX_*` environment variables.
    ///
    /// Note: `FLY_REGION` is intentionally ignored for tenant placement (it names the API Machine's
    /// own region, not where tenant sandboxes should be created).
    pub fn from_env() -> Result<Self, SandboxError> {
        let env_non_empty = |name: &str| {
            std::env::var(name)
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        };
        let token = env_non_empty("FLY_API_TOKEN")
            .or_else(|| env_non_empty("FLY_ACCESS_TOKEN"))
            .ok_or(SandboxError::MissingCredential)?;
        let endpoint = normalize_api_url(env_non_empty("FLY_API_HOSTNAME").as_deref())?;
        let app_per_project = env_non_empty("FLY_SANDBOX_APP_PER_PROJECT")
            .is_none_or(|v| !v.eq_ignore_ascii_case("false"));
        let scope = if app_per_project {
            let slug = env_non_empty("FLY_ORG_SLUG").unwrap_or_else(|| "personal".into());
            let app_prefix = env_non_empty("FLY_SANDBOX_APP_PREFIX")
                .unwrap_or_else(|| DEFAULT_APP_PREFIX.into());
            Scope::Organization { slug, app_prefix }
        } else {
            if env_non_empty("NODE_ENV").as_deref() == Some("production") {
                return Err(SandboxError::InvalidConfiguration);
            }
            let app = env_non_empty("FLY_SANDBOX_APP").ok_or(SandboxError::InvalidConfiguration)?;
            Scope::App(app)
        };
        let mut config = match scope {
            Scope::App(app) => Config::for_app(app),
            Scope::Organization { slug, app_prefix } => Config::for_org(slug, app_prefix),
        };
        config.endpoint = endpoint;
        if let Some(image) = env_non_empty("FLY_SANDBOX_IMAGE") {
            config.base_image = image;
        }
        config.egress_allowed_ports = parse_egress_allowed_ports(
            env_non_empty("FLY_SANDBOX_EGRESS_ALLOWED_PORTS").as_deref(),
        )?;
        config.private_services =
            parse_private_services(env_non_empty("FLY_SANDBOX_PRIVATE_SERVICES").as_deref())?;
        if let Some(raw_targets) = env_non_empty("SANDBOX_EGRESS_PROBE_TARGETS") {
            config.egress_probe_targets = Some(
                raw_targets
                    .split(',')
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
                    .collect(),
            );
        }
        if let Some(ms) = env_non_empty("SANDBOX_EGRESS_PROBE_TIMEOUT_MS")
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&v| v > 0)
        {
            config.egress_probe_timeout_ms = ms;
        }
        if let Some(gap_ms) =
            env_non_empty("FLY_API_MIN_REQUEST_GAP_MS").and_then(|v| v.parse::<u64>().ok())
        {
            config.request_gap = Duration::from_millis(gap_ms);
        }
        if let Some(store_cfg) = S3StoreConfig::from_env() {
            config.template_store = Some(Arc::new(S3ObjectStore::new(store_cfg)?));
        }
        Self::new(&SecretValue::new(token), config)
    }

    /// Derives the collision-free Fly app name for a project ID under this provider's prefix.
    pub fn app_name_for_project(&self, project_id: &str) -> Result<String, SandboxError> {
        let prefix = match &self.inner.config.scope {
            Scope::Organization { app_prefix, .. } => app_prefix.as_str(),
            Scope::App(app) => return Ok(app.clone()),
        };
        app_name_for_project(prefix, project_id)
    }

    /// Re-applies this provider's egress network policy to an existing Fly app.
    pub async fn reconcile_egress_policy(
        &self,
        app: &str,
    ) -> Result<Option<Vec<FlyNetworkPolicyPort>>, SandboxError> {
        let Some(ports) = self.inner.egress_allowed_ports() else {
            return Ok(None);
        };
        self.inner.apply_egress_policy(app).await?;
        Ok(Some(ports))
    }

    /// Updates a Machine's startup command and idle policy in one full-config update, starting it
    /// if parked.
    pub async fn activate_with_command(
        &self,
        id: &str,
        command: &[String],
        idle_action: SandboxIdleAction,
    ) -> Result<Arc<dyn Sandbox>, SandboxError> {
        if command.is_empty() {
            return Err(SandboxError::InvalidConfiguration);
        }
        let (app, machine_id) = parse_sandbox_id(id)?;
        let status = self
            .inner
            .apply_idle_action(app, machine_id, idle_action, Some(command))
            .await?;
        if status != Status::Running {
            self.inner.start_machine(app, machine_id).await?;
        }
        Ok(self.inner.build_sandbox(app, machine_id, Status::Running))
    }

    /// Deliberately retires a per-project Fly app after verifying no Machines remain in it.
    pub async fn destroy_app(&self, app: &str) -> Result<(), SandboxError> {
        if !self.inner.allows_app(app) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let remaining: Option<Vec<Machine>> = self
            .inner
            .fetch_json(RequestSpec {
                null_on_not_found: true,
                ..RequestSpec::get(
                    &["apps", app, "machines"],
                    &[],
                    self.inner.config.max_attempts,
                )
            })
            .await
            .map_err(|f| f.error)?;
        if remaining.as_ref().is_some_and(|m| !m.is_empty()) {
            return Err(SandboxError::ExecutionFailed(format!(
                "Refusing to delete Fly app \"{app}\" while a Machine remains"
            )));
        }
        if remaining.is_some() {
            self.inner
                .request_raw(RequestSpec {
                    method: Method::DELETE,
                    paths: &["apps", app],
                    query: &[],
                    body: None,
                    timeout: None,
                    attempts: self.inner.config.max_attempts,
                    null_on_not_found: true,
                    extra_retry_statuses: &[],
                    retry_filter: None,
                })
                .await
                .map_err(|f| f.error)?;
        }
        Ok(())
    }

    /// Deliberately retire exact recorded resources for one create attempt in the durable journal.
    pub async fn destroy_attempt(&self, attempt_id: &str) -> Result<(), SandboxError> {
        let Some(journal) = &self.inner.config.create_attempt_journal else {
            return Err(SandboxError::Unsupported);
        };
        let Some(attempt) = journal.get(attempt_id).await? else {
            return Ok(());
        };
        self.reclaim_attempt(&attempt).await?;
        journal.forget(attempt_id).await
    }

    /// Reconcile failed, abandoned, or timed-out durable create attempts from the journal.
    pub async fn reconcile_create_attempts(
        &self,
        opts: Option<ReconcileCreateAttemptsOptions>,
    ) -> Result<FlyCreateReconcileSummary, SandboxError> {
        let Some(journal) = &self.inner.config.create_attempt_journal else {
            return Ok(FlyCreateReconcileSummary::default());
        };
        let opts = opts.unwrap_or_default();
        let now = opts.now.unwrap_or_else(chrono::Utc::now);
        let timeout_ms = opts.create_timeout_ms.unwrap_or(10 * 60 * 1000) as i64;
        let cutoff = now - chrono::Duration::milliseconds(timeout_ms);
        let candidates = if let Some(ref attempt_id) = opts.attempt_id {
            journal.get(attempt_id).await?.into_iter().collect()
        } else {
            journal.reclaimable(cutoff).await?
        };
        let mut summary = FlyCreateReconcileSummary::default();
        for attempt in candidates {
            if attempt.state == FlyCreateAttemptState::Serving {
                continue;
            }
            match self.reclaim_attempt(&attempt).await {
                Ok(()) => {
                    if journal.forget(&attempt.attempt_id).await.is_ok() {
                        summary.deleted += 1;
                    } else {
                        summary.failed += 1;
                    }
                }
                Err(_) => summary.failed += 1,
            }
        }
        Ok(summary)
    }

    async fn reclaim_attempt(&self, attempt: &FlyCreateAttempt) -> Result<(), SandboxError> {
        if let Some(ref machine_id) = attempt.machine_id
            && attempt.machine_created_by_attempt_id.as_deref() == Some(&attempt.attempt_id)
        {
            self.inner
                .request_raw(RequestSpec {
                    method: Method::DELETE,
                    paths: &["apps", &attempt.app_name, "machines", machine_id],
                    query: &[("force", "true")],
                    body: None,
                    timeout: None,
                    attempts: self.inner.config.max_attempts,
                    null_on_not_found: true,
                    extra_retry_statuses: &[],
                    retry_filter: None,
                })
                .await
                .map_err(|f| f.error)?;
        }
        for vol in &attempt.volumes {
            if let Some(ref vol_id) = vol.id
                && vol.resolved == Some(true)
                && vol.created_by_attempt_id.as_deref() == Some(&attempt.attempt_id)
                && !vol.workspace
            {
                let _ = self
                    .inner
                    .request_raw(RequestSpec {
                        method: Method::DELETE,
                        paths: &["apps", &attempt.app_name, "volumes", vol_id],
                        query: &[],
                        body: None,
                        timeout: None,
                        attempts: self.inner.config.max_attempts,
                        null_on_not_found: true,
                        extra_retry_statuses: &[],
                        retry_filter: None,
                    })
                    .await;
            }
        }
        let mut owned_routes = BTreeMap::new();
        for addr in &attempt.addresses {
            if addr.owned
                && addr.resolved
                && let Some(ref ip) = addr.ip
            {
                owned_routes.insert(addr.target_app.clone(), ip.clone());
            }
        }
        if !owned_routes.is_empty() {
            self.inner
                .release_private_routes(
                    &owned_routes,
                    self.inner.network_for(&attempt.app_name).as_deref(),
                )
                .await;
        }
        if attempt.app_created_by_attempt_id.as_deref() == Some(&attempt.attempt_id)
            && attempt.app_create_resolved == Some(true)
        {
            let _ = self.destroy_app(&attempt.app_name).await;
        }
        Ok(())
    }
}

impl FlyInner {
    fn app_per_project(&self) -> bool {
        matches!(self.config.scope, Scope::Organization { .. })
    }

    fn org_slug(&self) -> &str {
        match &self.config.scope {
            Scope::Organization { slug, .. } => slug.as_str(),
            Scope::App(_) => "personal",
        }
    }

    fn allows_app(&self, name: &str) -> bool {
        if !label(name) {
            return false;
        }
        match &self.config.scope {
            Scope::App(app) => name == app,
            Scope::Organization { app_prefix, .. } => {
                let short = app_prefix[..app_prefix.len().min(42)].trim_end_matches('-');
                [app_prefix.as_str(), short].iter().any(|prefix| {
                    name.strip_prefix(prefix)
                        .is_some_and(|suffix| suffix.starts_with('-') && suffix.len() > 1)
                })
            }
        }
    }

    fn resolve_app(&self, project_id: &str) -> Result<String, SandboxError> {
        match &self.config.scope {
            Scope::App(app) => Ok(app.clone()),
            Scope::Organization { app_prefix, .. } => app_name_for_project(app_prefix, project_id),
        }
    }

    fn network_for(&self, app: &str) -> Option<String> {
        self.app_per_project().then(|| app.to_owned())
    }

    fn private_services(&self) -> Option<&[FlyPrivateService]> {
        if !self.app_per_project() {
            return None;
        }
        self.config.private_services.as_deref()
    }

    fn private_services_for_region(&self, region: &str) -> Option<&[FlyPrivateService]> {
        if !self.app_per_project() {
            return None;
        }
        if let Some(regional) = self.config.private_services_by_region.get(region) {
            return Some(regional.as_slice());
        }
        self.config.private_services.as_deref()
    }

    fn egress_allowed_ports(&self) -> Option<Vec<FlyNetworkPolicyPort>> {
        merge_egress_ports(
            self.config.egress_allowed_ports.as_deref(),
            self.private_services(),
        )
    }

    fn preview_service(&self, action: SandboxIdleAction) -> Option<MachineService> {
        if !self.config.public_service {
            return None;
        }
        Some(MachineService {
            protocol: "tcp".into(),
            internal_port: self.config.preview_port,
            ports: vec![
                MachineServicePort {
                    port: 80,
                    handlers: Some(vec!["http".into()]),
                    force_https: Some(true),
                },
                MachineServicePort {
                    port: 443,
                    handlers: Some(vec!["tls".into(), "http".into()]),
                    force_https: None,
                },
            ],
            autostart: Some(true),
            autostop: Some(idle_action_str(action).into()),
            min_machines_running: Some(0),
        })
    }

    fn render_preview_url(&self, app: &str, machine_id: &str, port: Option<u16>) -> String {
        let port = port.unwrap_or(self.config.preview_port);
        self.config
            .preview_url_template
            .replace("{app}", app)
            .replace("{machineId}", machine_id)
            .replace("{port}", &port.to_string())
    }

    fn build_sandbox(
        self: &Arc<Self>,
        app: &str,
        machine_id: &str,
        status: Status,
    ) -> Arc<dyn Sandbox> {
        Arc::new(FlyMachineSandbox {
            inner: Arc::clone(self),
            id: to_sandbox_id(app, machine_id),
            app: app.to_owned(),
            machine_id: machine_id.to_owned(),
            status: RwLock::new(status),
        })
    }

    async fn pace(&self) {
        if self.config.request_gap.is_zero() {
            return;
        }
        let mut slot = self.next_request.lock().await;
        sleep_until(*slot).await;
        *slot = Instant::now() + self.config.request_gap;
    }

    async fn request_raw(&self, spec: RequestSpec<'_>) -> Result<Option<Vec<u8>>, ApiFailure> {
        let attempts = spec.attempts.max(1);
        let mut last_failure: Option<ApiFailure> = None;

        for attempt in 1..=attempts {
            self.pace().await;
            let mut builder = self
                .client
                .request(spec.method.clone(), spec.paths)
                .map_err(|err| ApiFailure {
                    status: 0,
                    body: String::new(),
                    error: err.into(),
                })?;
            if !spec.query.is_empty() {
                builder = builder.query(spec.query);
            }
            if let Some(payload) = spec.body {
                builder = builder.json(payload);
            }
            if let Some(timeout) = spec.timeout {
                builder = builder.timeout(timeout);
            }

            let mut retry_after: Option<String> = None;
            let failure = match send(builder).await {
                Ok(reply) => {
                    let status = reply.status();
                    retry_after = reply
                        .headers()
                        .get(header::RETRY_AFTER)
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    let raw = body(reply).await.map_err(|err| ApiFailure {
                        status: status.as_u16(),
                        body: String::new(),
                        error: err.into(),
                    })?;
                    if status.is_success() {
                        return Ok(Some(raw));
                    }
                    if spec.null_on_not_found && status == StatusCode::NOT_FOUND {
                        return Ok(None);
                    }
                    let text = String::from_utf8_lossy(&raw).into_owned();
                    let truncated: String = text.chars().take(500).collect();
                    ApiFailure {
                        status: status.as_u16(),
                        body: truncated,
                        error: SandboxError::Transport(HttpError::Rejected(status.as_u16())),
                    }
                }
                Err(err) => ApiFailure {
                    status: 0,
                    body: err.to_string(),
                    error: err.into(),
                },
            };

            let extra_retry = spec.extra_retry_statuses.contains(&failure.status)
                && spec
                    .retry_filter
                    .is_none_or(|pred| pred(failure.status, &failure.body));
            let retryable = is_retryable_status(failure.status) || extra_retry;
            last_failure = Some(failure);
            if !retryable || attempt == attempts {
                break;
            }
            let delay = retry_delay_with_base(
                attempt,
                retry_after.as_deref(),
                self.config.retry_base_delay,
            );
            sleep(delay).await;
        }

        Err(last_failure.unwrap_or(ApiFailure {
            status: 0,
            body: "unknown failure".into(),
            error: SandboxError::Transport(HttpError::Unavailable),
        }))
    }

    async fn fetch_json<T: DeserializeOwned>(
        &self,
        spec: RequestSpec<'_>,
    ) -> Result<Option<T>, ApiFailure> {
        let Some(bytes) = self.request_raw(spec).await? else {
            return Ok(None);
        };
        if bytes.is_empty() || bytes.iter().all(u8::is_ascii_whitespace) {
            return Ok(None);
        }
        let parsed = serde_json::from_slice(&bytes).map_err(|_| ApiFailure {
            status: 200,
            body: String::from_utf8_lossy(&bytes).chars().take(200).collect(),
            error: SandboxError::Transport(HttpError::InvalidResponse),
        })?;
        Ok(Some(parsed))
    }

    async fn apps(&self) -> Result<Vec<String>, SandboxError> {
        let slug = match &self.config.scope {
            Scope::App(app) => return Ok(vec![app.clone()]),
            Scope::Organization { slug, .. } => slug,
        };
        let listing: Apps = self
            .fetch_json(RequestSpec {
                null_on_not_found: true,
                ..RequestSpec::get(&["apps"], &[("org_slug", slug)], self.config.max_attempts)
            })
            .await
            .map_err(|f| f.error)?
            .ok_or(HttpError::InvalidResponse)?;
        if listing.next_cursor.is_some_and(|cursor| !cursor.is_empty())
            || listing
                .total_apps
                .is_some_and(|count| count != listing.apps.len())
        {
            return Err(HttpError::InvalidResponse.into());
        }
        let mut seen = HashSet::new();
        let mut apps = Vec::new();
        for app in listing.apps {
            if !label(&app.name) || !seen.insert(app.name.clone()) {
                return Err(HttpError::InvalidResponse.into());
            }
            if self.allows_app(&app.name) {
                if apps.len() == MAX_APPS {
                    return Err(HttpError::InvalidResponse.into());
                }
                apps.push(app.name);
            }
        }
        Ok(apps)
    }

    fn descriptor(&self, app: &str, machine: Machine) -> Result<Option<Descriptor>, SandboxError> {
        if !machine_id(&machine.id) {
            return Err(HttpError::InvalidResponse.into());
        }
        let labels = machine.config.metadata.unwrap_or_default();
        let lookup = |key| labels.get(&format!("{}.{key}", self.config.metadata_prefix));
        if lookup("managed").is_none_or(|value| value != "true") {
            return Ok(None);
        }
        let status = map_machine_state(&machine.state);
        let started_at = machine
            .events
            .into_iter()
            .filter(|event| event.kind == "start")
            .filter_map(|event| event.timestamp)
            .min()
            .and_then(chrono::DateTime::from_timestamp_millis);
        Ok(Some(Descriptor {
            id: to_sandbox_id(app, &machine.id),
            project_id: lookup("projectId").cloned(),
            created_at: machine.created_at.and_then(|value| value.parse().ok()),
            started_at,
            status,
            template_ref: lookup("templateId").cloned().or(machine.config.image),
            volume_name: lookup("volumeName").cloned(),
            labels,
            ports: Vec::new(),
        }))
    }

    async fn apply_egress_policy(&self, app: &str) -> Result<(), SandboxError> {
        let Some(ports) = self.egress_allowed_ports() else {
            return Ok(());
        };
        let name = &self.config.egress_policy_name;
        let existing_id = self
            .fetch_json::<Value>(RequestSpec {
                null_on_not_found: true,
                ..RequestSpec::get(
                    &["apps", app, "network_policies"],
                    &[],
                    self.config.max_attempts,
                )
            })
            .await
            .ok()
            .flatten()
            .and_then(|listed| extract_policy_id(&listed, name));
        let policy = FlyNetworkPolicy {
            id: existing_id,
            name: name.clone(),
            selector: FlyNetworkPolicySelector { all: Some(true) },
            rules: vec![FlyNetworkPolicyRule {
                action: "allow".into(),
                direction: "egress".into(),
                ports,
            }],
        };
        let body = serde_json::to_value(&policy).map_err(|_| SandboxError::InvalidConfiguration)?;
        self.request_raw(RequestSpec {
            method: Method::POST,
            paths: &["apps", app, "network_policies"],
            query: &[],
            body: Some(&body),
            timeout: None,
            attempts: self.config.max_attempts,
            null_on_not_found: false,
            extra_retry_statuses: &[],
            retry_filter: None,
        })
        .await
        .map_err(|f| f.error)?;
        Ok(())
    }

    async fn read_applied_policy_ports(&self, app: &str) -> Option<Vec<FlyNetworkPolicyPort>> {
        let listed = self
            .fetch_json::<Value>(RequestSpec {
                null_on_not_found: true,
                ..RequestSpec::get(
                    &["apps", app, "network_policies"],
                    &[],
                    self.config.max_attempts,
                )
            })
            .await
            .ok()
            .flatten()?;
        extract_policy_ports(&listed, &self.config.egress_policy_name)
    }

    async fn ensure_app(
        &self,
        app: &str,
        allocate_private_routes: bool,
    ) -> Result<(BTreeMap<String, String>, bool), SandboxError> {
        let existing: Option<Value> = self
            .fetch_json(RequestSpec {
                null_on_not_found: true,
                ..RequestSpec::get(&["apps", app], &[], self.config.max_attempts)
            })
            .await
            .map_err(|f| f.error)?;

        let mut created_here = false;
        if existing.is_none() {
            let mut body = serde_json::Map::new();
            body.insert("name".into(), json_value!(app));
            body.insert("org_slug".into(), json_value!(self.org_slug()));
            if let Some(network) = self.network_for(app) {
                body.insert("network".into(), json_value!(network));
            }
            let payload = Value::Object(body);
            match self
                .request_raw(RequestSpec {
                    method: Method::POST,
                    paths: &["apps"],
                    query: &[],
                    body: Some(&payload),
                    timeout: None,
                    attempts: self.config.max_attempts,
                    null_on_not_found: false,
                    extra_retry_statuses: &[],
                    retry_filter: None,
                })
                .await
            {
                Ok(_) => created_here = true,
                Err(failure) if matches!(failure.status, 409 | 422) => {}
                Err(failure) => return Err(failure.error),
            }
        }

        if created_here && self.config.assign_shared_ipv4 {
            let payload = json_value!({ "type": self.config.ip_assignment_type });
            let _ = self
                .request_raw(RequestSpec {
                    method: Method::POST,
                    paths: &["apps", app, "ip_assignments"],
                    query: &[],
                    body: Some(&payload),
                    timeout: None,
                    attempts: self.config.max_attempts,
                    null_on_not_found: false,
                    extra_retry_statuses: &[],
                    retry_filter: None,
                })
                .await;
        }

        self.apply_egress_policy(app).await?;

        if !allocate_private_routes {
            return Ok((BTreeMap::new(), created_here));
        }

        let routes = self.ensure_private_routes(app, existing.is_some()).await?;
        Ok((routes, created_here))
    }

    async fn ensure_private_routes(
        &self,
        app: &str,
        app_existed: bool,
    ) -> Result<BTreeMap<String, String>, SandboxError> {
        let Some(services) = self.private_services() else {
            return Ok(BTreeMap::new());
        };
        let Some(network) = self.network_for(app) else {
            return Ok(BTreeMap::new());
        };
        let mut routes = if app_existed {
            self.recorded_private_routes(app).await
        } else {
            BTreeMap::new()
        };
        for service in services {
            if routes.contains_key(&service.app) {
                continue;
            }
            let ip = self.allocate_private_address(service, &network).await?;
            routes.insert(service.app.clone(), ip);
        }
        Ok(routes)
    }

    async fn recorded_private_routes(&self, app: &str) -> BTreeMap<String, String> {
        let key = format!(
            "{}.{PRIVATE_ROUTES_METADATA_SUFFIX}",
            self.config.metadata_prefix
        );
        let machines = self
            .fetch_json::<Vec<Machine>>(RequestSpec {
                null_on_not_found: true,
                ..RequestSpec::get(&["apps", app, "machines"], &[], self.config.max_attempts)
            })
            .await
            .ok()
            .flatten();
        for machine in machines.into_iter().flatten() {
            if let Some(raw) = machine.config.metadata.as_ref().and_then(|m| m.get(&key)) {
                return decode_private_routes(Some(raw));
            }
        }
        BTreeMap::new()
    }

    async fn list_private_assignments(
        &self,
        app: &str,
    ) -> Result<Vec<(String, Option<String>)>, SandboxError> {
        let listed = self
            .fetch_json::<Value>(RequestSpec {
                null_on_not_found: true,
                ..RequestSpec::get(
                    &["apps", app, "ip_assignments"],
                    &[],
                    self.config.max_attempts,
                )
            })
            .await
            .map_err(|f| f.error)?;
        let Some(listed) = listed else {
            return Ok(Vec::new());
        };
        let items = listed
            .as_array()
            .or_else(|| listed.get("ips").and_then(Value::as_array))
            .or_else(|| listed.get("ip_assignments").and_then(Value::as_array));
        let mut out = Vec::new();
        for item in items.into_iter().flatten() {
            let Some(ip) = item.get("ip").and_then(Value::as_str) else {
                continue;
            };
            let network = match item.get("network") {
                Some(Value::String(name)) => Some(name.clone()),
                Some(Value::Object(obj)) => {
                    let same_org = obj
                        .get("org_slug")
                        .and_then(Value::as_str)
                        .is_none_or(|org| org == self.org_slug());
                    if same_org {
                        obj.get("name").and_then(Value::as_str).map(str::to_owned)
                    } else {
                        None
                    }
                }
                _ => None,
            };
            out.push((ip.to_owned(), network));
        }
        Ok(out)
    }

    async fn allocate_private_address(
        &self,
        service: &FlyPrivateService,
        network: &str,
    ) -> Result<String, SandboxError> {
        let payload = json_value!({
            "type": self.config.private_ip_assignment_type,
            "network": network,
        });
        match self
            .fetch_json::<Value>(RequestSpec {
                method: Method::POST,
                paths: &["apps", &service.app, "ip_assignments"],
                query: &[],
                body: Some(&payload),
                timeout: None,
                attempts: self.config.max_attempts,
                null_on_not_found: false,
                extra_retry_statuses: &[],
                retry_filter: None,
            })
            .await
        {
            Ok(Some(value)) => value
                .get("ip")
                .and_then(Value::as_str)
                .filter(|ip| !ip.is_empty())
                .map(str::to_owned)
                .ok_or(SandboxError::Transport(HttpError::InvalidResponse)),
            Ok(None) => Err(SandboxError::Transport(HttpError::InvalidResponse)),
            Err(failure) if matches!(failure.status, 409 | 422) => {
                let assignments = self.list_private_assignments(&service.app).await?;
                assignments
                    .into_iter()
                    .find(|(_, net)| net.as_deref() == Some(network))
                    .map(|(ip, _)| ip)
                    .ok_or(failure.error)
            }
            Err(failure) => Err(failure.error),
        }
    }

    async fn release_private_routes(
        &self,
        routes: &BTreeMap<String, String>,
        network: Option<&str>,
    ) {
        let Some(network) = network else {
            return;
        };
        for (target, ip) in routes {
            let Ok(assignments) = self.list_private_assignments(target).await else {
                continue;
            };
            let matches = assignments.iter().any(|(assigned_ip, assigned_net)| {
                assigned_ip == ip && assigned_net.as_deref() == Some(network)
            });
            if !matches {
                continue;
            }
            let _ = self
                .request_raw(RequestSpec {
                    method: Method::DELETE,
                    paths: &["apps", target, "ip_assignments", ip],
                    query: &[],
                    body: None,
                    timeout: None,
                    attempts: self.config.max_attempts,
                    null_on_not_found: true,
                    extra_retry_statuses: &[],
                    retry_filter: None,
                })
                .await;
        }
    }

    async fn ensure_volume(
        &self,
        app: &str,
        logical_name: &str,
        size_gb: u64,
        compute: &MachineGuest,
        region: &str,
    ) -> Result<String, SandboxError> {
        let fly_name = workspace_volume_name(logical_name);
        let existing: Option<Vec<FlyVolume>> = self
            .fetch_json(RequestSpec {
                null_on_not_found: true,
                ..RequestSpec::get(&["apps", app, "volumes"], &[], self.config.max_attempts)
            })
            .await
            .map_err(|f| f.error)?;
        if let Some(found) = existing.into_iter().flatten().find(|vol| {
            vol.name == fly_name
                && !matches!(vol.state.as_deref(), Some("destroyed" | "destroying"))
        }) {
            return Ok(found.id);
        }
        let body = json_value!({
            "name": fly_name,
            "region": region,
            "size_gb": size_gb,
            "encrypted": true,
            "compute": compute,
        });
        let created: FlyVolume = self
            .fetch_json(RequestSpec {
                method: Method::POST,
                paths: &["apps", app, "volumes"],
                query: &[],
                body: Some(&body),
                timeout: None,
                attempts: self.config.max_attempts,
                null_on_not_found: false,
                extra_retry_statuses: &[],
                retry_filter: None,
            })
            .await
            .map_err(|f| f.error)?
            .ok_or(HttpError::InvalidResponse)?;
        if created.id.is_empty() {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(created.id)
    }

    async fn read_machine(
        &self,
        app: &str,
        machine_id: &str,
    ) -> Result<Option<Machine>, SandboxError> {
        self.fetch_json(RequestSpec {
            null_on_not_found: true,
            ..RequestSpec::get(
                &["apps", app, "machines", machine_id],
                &[],
                self.config.max_attempts,
            )
        })
        .await
        .map_err(|f| f.error)
    }

    async fn start_machine(&self, app: &str, machine_id: &str) -> Result<(), SandboxError> {
        match self
            .request_raw(RequestSpec {
                method: Method::POST,
                paths: &["apps", app, "machines", machine_id, "start"],
                query: &[],
                body: None,
                timeout: None,
                attempts: self.config.max_attempts,
                null_on_not_found: false,
                extra_retry_statuses: &[],
                retry_filter: None,
            })
            .await
        {
            Ok(_) => {}
            Err(failure) => {
                let state = self
                    .read_machine(app, machine_id)
                    .await
                    .ok()
                    .flatten()
                    .map(|m| m.state);
                match state.as_deref() {
                    Some("started") => return Ok(()),
                    Some("starting") => {}
                    _ => return Err(failure.error),
                }
            }
        }
        self.wait_for_started(app, machine_id).await
    }

    async fn wait_for_started(&self, app: &str, machine_id: &str) -> Result<(), SandboxError> {
        self.wait_for_started_with_timeout(
            app,
            machine_id,
            Duration::from_secs(self.config.start_timeout_seconds.max(1)),
        )
        .await
    }

    async fn wait_for_started_with_timeout(
        &self,
        app: &str,
        machine_id: &str,
        budget: Duration,
    ) -> Result<(), SandboxError> {
        let total_seconds = budget.as_secs().max(1);
        let deadline = Instant::now() + Duration::from_secs(total_seconds);
        loop {
            let remaining = deadline
                .saturating_duration_since(Instant::now())
                .as_secs()
                .clamp(1, MAX_WAIT_SECONDS);
            let timeout_str = remaining.to_string();
            let round = self
                .request_raw(RequestSpec {
                    method: Method::GET,
                    paths: &["apps", app, "machines", machine_id, "wait"],
                    query: &[("state", "started"), ("timeout", &timeout_str)],
                    body: None,
                    timeout: Some(Duration::from_secs(remaining + 15)),
                    attempts: 1,
                    null_on_not_found: false,
                    extra_retry_statuses: &[],
                    retry_filter: None,
                })
                .await;
            if round.is_ok() {
                return Ok(());
            }
            let observed = self
                .read_machine(app, machine_id)
                .await
                .ok()
                .flatten()
                .map(|m| m.state);
            if observed.as_deref() == Some("started") {
                return Ok(());
            }
            if !matches!(observed.as_deref(), Some("created" | "starting")) {
                return Err(SandboxError::Timeout);
            }
            if Instant::now() >= deadline {
                return Err(SandboxError::Timeout);
            }
            sleep(self.config.retry_base_delay.min(Duration::from_secs(1))).await;
        }
    }

    async fn apply_idle_action(
        &self,
        app: &str,
        machine_id: &str,
        action: SandboxIdleAction,
        command: Option<&[String]>,
    ) -> Result<Status, SandboxError> {
        let Some(machine) = self.read_machine(app, machine_id).await? else {
            return Err(SandboxError::NotFound);
        };
        let action_str = idle_action_str(action);
        let same_policy = machine.config.services.as_ref().is_none_or(|services| {
            services
                .iter()
                .all(|s| s.autostop.as_deref().unwrap_or("off") == action_str)
        });
        let same_command = command.is_none_or(|cmd| {
            machine
                .config
                .init
                .as_ref()
                .and_then(|init| init.exec.as_deref())
                == Some(cmd)
        });
        if same_policy && same_command {
            return Ok(map_machine_state(&machine.state));
        }

        let mut next_config = machine.config;
        if let Some(services) = next_config.services.as_mut() {
            for service in services {
                service.autostop = Some(action_str.to_owned());
            }
        }
        if let Some(cmd) = command {
            let mut init = next_config.init.unwrap_or_default();
            init.exec = Some(cmd.to_vec());
            init.entrypoint = None;
            init.cmd = None;
            next_config.init = Some(init);
        }

        let was_running = matches!(machine.state.as_str(), "started" | "starting");
        let mut update_body = serde_json::Map::new();
        update_body.insert(
            "config".into(),
            serde_json::to_value(&next_config).map_err(|_| SandboxError::InvalidConfiguration)?,
        );
        if let Some(name) = machine.name {
            update_body.insert("name".into(), json_value!(name));
        }
        if let Some(region) = machine.region {
            update_body.insert("region".into(), json_value!(region));
        }
        if !was_running {
            update_body.insert("skip_launch".into(), json_value!(true));
        }
        let payload = Value::Object(update_body);
        self.request_raw(RequestSpec {
            method: Method::POST,
            paths: &["apps", app, "machines", machine_id],
            query: &[],
            body: Some(&payload),
            timeout: None,
            attempts: self.config.max_attempts,
            null_on_not_found: false,
            extra_retry_statuses: &[],
            retry_filter: None,
        })
        .await
        .map_err(|f| f.error)?;
        if was_running {
            self.wait_for_started(app, machine_id).await?;
            Ok(Status::Running)
        } else {
            Ok(map_machine_state(&machine.state))
        }
    }

    async fn raw_exec_once(
        &self,
        app: &str,
        machine_id: &str,
        command: &[String],
        timeout_seconds: u64,
    ) -> Result<FlyExecResponse, SandboxError> {
        let payload = json_value!({
            "command": command,
            "timeout": timeout_seconds,
        });
        let http_timeout = Duration::from_secs(timeout_seconds + 15);
        for attempt in 1..=EXEC_PRECONDITION_ATTEMPTS {
            match self
                .fetch_json::<FlyExecResponse>(RequestSpec {
                    method: Method::POST,
                    paths: &["apps", app, "machines", machine_id, "exec"],
                    query: &[],
                    body: Some(&payload),
                    timeout: Some(http_timeout),
                    attempts: self.config.max_attempts,
                    null_on_not_found: false,
                    extra_retry_statuses: &[404],
                    retry_filter: None,
                })
                .await
            {
                Ok(Some(response)) => return Ok(response),
                Ok(None) => return Ok(FlyExecResponse::default()),
                Err(failure) => {
                    if failure.status != 412 {
                        return Err(failure.error);
                    }
                    let state = self
                        .read_machine(app, machine_id)
                        .await
                        .ok()
                        .flatten()
                        .map(|m| m.state);
                    let transient = is_transient_exec_precondition(
                        failure.status,
                        &failure.body,
                        state.as_deref(),
                    );
                    if !transient || attempt == EXEC_PRECONDITION_ATTEMPTS {
                        let reported_state = state.as_deref().unwrap_or("unreadable");
                        return Err(SandboxError::ExecutionFailed(format!(
                            "{} (machine {machine_id} state: {reported_state})",
                            failure.body
                        )));
                    }
                    if state.as_deref() != Some("started") {
                        let _ = self.wait_for_started(app, machine_id).await;
                    }
                    let backoff_ms = EXEC_PRECONDITION_BACKOFF_MS
                        .get(attempt - 1)
                        .copied()
                        .unwrap_or(*EXEC_PRECONDITION_BACKOFF_MS.last().unwrap());
                    let scaled = backoff_ms.min(
                        (self.config.retry_base_delay.as_millis() as u64)
                            .saturating_mul(1u64 << (attempt - 1)),
                    );
                    sleep(Duration::from_millis(scaled)).await;
                }
            }
        }
        Err(SandboxError::ExecutionFailed(
            "Fly exec failed after precondition retries".into(),
        ))
    }
}

struct MachineRawExec {
    inner: Arc<FlyInner>,
    app: String,
    machine_id: String,
}

#[async_trait]
impl RawExec for MachineRawExec {
    async fn run(
        &self,
        command: Vec<String>,
        timeout_seconds: u64,
    ) -> Result<FlyExecResponse, SandboxError> {
        self.inner
            .raw_exec_once(&self.app, &self.machine_id, &command, timeout_seconds)
            .await
    }
}

#[async_trait]
impl SandboxInventory for FlySandbox {
    fn name(&self) -> &'static str {
        "flyio"
    }

    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError> {
        let (app, machine) = parse_sandbox_id(id)?;
        if !self.inner.allows_app(app) || !machine_id(machine) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let inspected = self.inner.read_machine(app, machine).await?;
        if let Some(inspected) = inspected {
            if inspected.id != machine {
                return Err(HttpError::InvalidResponse.into());
            }
            self.inner.descriptor(app, inspected)
        } else {
            Ok(None)
        }
    }

    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        let mut sandboxes = Vec::new();
        for app in self.inner.apps().await? {
            let machines: Option<Vec<Machine>> = self
                .inner
                .fetch_json(RequestSpec {
                    null_on_not_found: true,
                    ..RequestSpec::get(
                        &["apps", &app, "machines"],
                        &[],
                        self.inner.config.max_attempts,
                    )
                })
                .await
                .map_err(|f| f.error)?;
            for machine in machines.into_iter().flatten() {
                if let Some(item) = self
                    .inner
                    .descriptor(&app, machine)?
                    .filter(|item| query.matches(item))
                {
                    sandboxes.push(item);
                }
            }
        }
        Ok(sandboxes)
    }
}

#[async_trait]
impl SandboxProvider for FlySandbox {
    fn name(&self) -> &str {
        "flyio"
    }

    fn hosting_capabilities(&self) -> Option<ProductionHostingCapabilities> {
        Some(ProductionHostingCapabilities {
            long_lived: true,
            routable: true,
        })
    }

    fn default_idle_action(&self) -> Option<SandboxIdleAction> {
        Some(self.inner.config.autostop)
    }

    fn supports(&self, capability: ProviderCapability) -> bool {
        match capability {
            ProviderCapability::Activate
            | ProviderCapability::Describe
            | ProviderCapability::Find
            | ProviderCapability::VerifyEgress => true,
            ProviderCapability::CommitTemplate
            | ProviderCapability::GetTemplate
            | ProviderCapability::ListTemplates
            | ProviderCapability::RemoveTemplate => self.inner.config.template_store.is_some(),
            _ => false,
        }
    }

    async fn create(&self, config: SandboxConfig) -> Result<Arc<dyn Sandbox>, SandboxError> {
        let template_manifest = if let Some(ref template_id) = config.template_id {
            let Some(ref store) = self.inner.config.template_store else {
                return Err(SandboxError::Unsupported);
            };
            let manifest = get_template_manifest(store.as_ref(), template_id)
                .await?
                .ok_or(SandboxError::NotFound)?;
            Some((template_id.clone(), manifest))
        } else {
            None
        };

        if let Some(ref journal) = self.inner.config.create_attempt_journal {
            journal.assert_create_allowed().await?;
        }

        // Validate every `.flycast` host across both env and self_delivered_env BEFORE provisioning.
        let mut combined_env = config.env.clone().unwrap_or_default();
        if let Some(self_env) = &config.self_delivered_env {
            for (k, v) in self_env {
                combined_env.insert(k.clone(), v.clone());
            }
        }
        let region = config
            .region
            .as_deref()
            .filter(|r| !r.is_empty())
            .unwrap_or(&self.inner.config.region)
            .to_owned();
        assert_private_routes_for_env(
            Some(&combined_env),
            self.inner.private_services_for_region(&region),
        )?;

        let app = self.inner.resolve_app(&config.project_id)?;
        let attempt_id = format!("att-{}", next_lease_id());
        if let Some(ref journal) = self.inner.config.create_attempt_journal {
            journal
                .begin(FlyCreateAttempt {
                    attempt_id: attempt_id.clone(),
                    project_id: config.project_id.clone(),
                    app_name: app.clone(),
                    state: FlyCreateAttemptState::Creating,
                    generation: Some(1),
                    sandbox_id: None,
                    machine_create_failed: None,
                    machine_create_outcome: None,
                    machine_id: None,
                    machine_created_by_attempt_id: None,
                    app_created_by_attempt_id: None,
                    app_create_resolved: None,
                    machine_adopted: None,
                    volumes: Vec::new(),
                    addresses: Vec::new(),
                })
                .await?;
        }
        let (private_routes, _) = self.inner.ensure_app(&app, true).await?;

        let prefix = &self.inner.config.metadata_prefix;
        let mut metadata = BTreeMap::new();
        metadata.insert(format!("{prefix}.projectId"), config.project_id.clone());
        metadata.insert(format!("{prefix}.managed"), "true".into());
        if let Some((ref tpl_id, _)) = template_manifest {
            metadata.insert(format!("{prefix}.templateId"), tpl_id.clone());
        }
        if !private_routes.is_empty() {
            metadata.insert(
                format!("{prefix}.{PRIVATE_ROUTES_METADATA_SUFFIX}"),
                encode_private_routes(&private_routes),
            );
        }
        if let Some(labels) = &config.labels {
            for (k, v) in labels {
                metadata.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }

        let guest = MachineGuest {
            cpus: Some(
                config
                    .resources
                    .as_ref()
                    .map_or(self.inner.config.default_cpu, |r| r.cpu.max(1.0) as u32),
            ),
            cpu_kind: Some(
                cpu_kind_str(
                    config
                        .resources
                        .as_ref()
                        .and_then(|r| r.cpu_kind)
                        .unwrap_or(self.inner.config.default_cpu_kind),
                )
                .to_owned(),
            ),
            memory_mb: Some(
                config
                    .resources
                    .as_ref()
                    .map_or(self.inner.config.default_memory_mb, |r| r.memory_mb),
            ),
        };

        let mounts = if let Some(volume_name) = config.volume_name.as_deref() {
            metadata.insert(format!("{prefix}.volumeName"), volume_name.to_owned());
            let size_gb = config
                .resources
                .as_ref()
                .filter(|r| r.disk_mb > 0)
                .map_or(self.inner.config.default_volume_gb, |r| {
                    r.disk_mb.div_ceil(1024).max(1)
                });
            let volume_id = self
                .inner
                .ensure_volume(&app, volume_name, size_gb, &guest, &region)
                .await?;
            Some(vec![MachineMount {
                volume: Some(volume_id),
                name: None,
                path: config
                    .volume_mount_path
                    .unwrap_or_else(|| WORKSPACE_PATH.to_owned()),
            }])
        } else {
            None
        };

        let services = self
            .inner
            .preview_service(config.idle_action.unwrap_or(self.inner.config.autostop))
            .map(|service| vec![service]);
        let init = config
            .command
            .filter(|cmd| !cmd.is_empty())
            .map(|exec| MachineInit {
                exec: Some(exec),
                entrypoint: None,
                cmd: None,
            });
        let machine_config = MachineConfig {
            image: Some(
                config
                    .image
                    .unwrap_or_else(|| self.inner.config.base_image.clone()),
            ),
            env: config.env,
            metadata: Some(metadata),
            guest: Some(guest),
            mounts,
            services,
            restart: Some(MachineRestart {
                policy: Some(
                    restart_policy_str(config.restart_policy.unwrap_or(RestartPolicy::No))
                        .to_owned(),
                ),
            }),
            auto_destroy: Some(false),
            init,
        };
        let payload = json_value!({
            "region": region,
            "config": machine_config,
        });
        let filter = |status: u16, body: &str| {
            let lower = body.to_ascii_lowercase();
            if status == 400 {
                return lower.contains("volume not found");
            }
            if status == 412 {
                return lower.contains("volume already claimed by machine")
                    || lower.contains("volume_placement_capacity");
            }
            true
        };
        let created: Machine = self
            .inner
            .fetch_json(RequestSpec {
                method: Method::POST,
                paths: &["apps", &app, "machines"],
                query: &[],
                body: Some(&payload),
                timeout: None,
                attempts: MACHINE_CREATE_ATTEMPTS.max(self.inner.config.max_attempts),
                null_on_not_found: false,
                extra_retry_statuses: &[400, 404, 412],
                retry_filter: Some(&filter),
            })
            .await
            .map_err(|f| f.error)?
            .ok_or(HttpError::InvalidResponse)?;
        if created.id.is_empty() {
            return Err(HttpError::InvalidResponse.into());
        }
        if let Some(ref journal) = self.inner.config.create_attempt_journal {
            let _ = journal
                .record_machine_provenance(&attempt_id, &created.id)
                .await;
        }
        self.inner.wait_for_started(&app, &created.id).await?;
        let sandbox = self.inner.build_sandbox(&app, &created.id, Status::Running);

        if let Some((tpl_id, manifest)) = template_manifest
            && let Some(ref store) = self.inner.config.template_store
        {
            let l_key = lease_key(store.as_ref(), &tpl_id, &next_lease_id());
            let _ = store.put_text(&l_key, "1", "text/plain").await;
            let restore_res: Result<(), SandboxError> = async {
                let get_url = store
                    .presign_get(
                        &archive_key(store.as_ref(), &tpl_id),
                        self.inner.config.template_presign_expiry_seconds,
                    )
                    .await?;
                let cmd = build_restore_command(
                    &manifest.capture_paths,
                    &get_url,
                    self.inner.config.template_max_archive_bytes,
                );
                let exec_res = sandbox
                    .exec(
                        &cmd,
                        Some(ExecOptions {
                            cwd: Some("/".to_owned()),
                            timeout: Some(self.inner.config.template_transfer_timeout_ms),
                            ..ExecOptions::default()
                        }),
                    )
                    .await?;
                if exec_res.exit_code != 0 {
                    return Err(SandboxError::ExecutionFailed(format!(
                        "Fly template restore failed (exit {}): {}",
                        exec_res.exit_code,
                        exec_res.stderr.trim()
                    )));
                }
                Ok(())
            }
            .await;
            let _ = store.remove(&[l_key]).await;
            if let Err(err) = restore_res {
                let _ = self.destroy(sandbox.id()).await;
                if let Some(ref journal) = self.inner.config.create_attempt_journal {
                    let _ = journal
                        .mark_state(&attempt_id, FlyCreateAttemptState::Failed, None)
                        .await;
                }
                return Err(err);
            }
        }

        if let Some(ref journal) = self.inner.config.create_attempt_journal {
            let _ = journal
                .mark_state(
                    &attempt_id,
                    FlyCreateAttemptState::Serving,
                    Some(sandbox.id()),
                )
                .await;
        }
        Ok(sandbox)
    }

    async fn get(&self, id: &str) -> Result<Option<Arc<dyn Sandbox>>, SandboxError> {
        let Ok((app, machine_id)) = parse_sandbox_id(id) else {
            return Ok(None);
        };
        let Some(machine) = self.inner.read_machine(app, machine_id).await? else {
            return Ok(None);
        };
        if machine.state == "destroyed" {
            return Ok(None);
        }
        Ok(Some(self.inner.build_sandbox(
            app,
            &machine.id,
            map_machine_state(&machine.state),
        )))
    }

    async fn list(&self, _user_id: &str) -> Result<Vec<Arc<dyn Sandbox>>, SandboxError> {
        let managed_key = format!("{}.managed", self.inner.config.metadata_prefix);
        if let Scope::App(app) = &self.inner.config.scope {
            let machines: Option<Vec<Machine>> = self
                .inner
                .fetch_json(RequestSpec {
                    null_on_not_found: true,
                    ..RequestSpec::get(
                        &["apps", app, "machines"],
                        &[],
                        self.inner.config.max_attempts,
                    )
                })
                .await
                .map_err(|f| f.error)?;
            return Ok(machines
                .into_iter()
                .flatten()
                .filter(|m| {
                    m.config
                        .metadata
                        .as_ref()
                        .and_then(|meta| meta.get(&managed_key))
                        .is_some_and(|v| v == "true")
                })
                .map(|m| {
                    self.inner
                        .build_sandbox(app, &m.id, map_machine_state(&m.state))
                })
                .collect());
        }

        let mut sandboxes = Vec::new();
        let mut cursor: Option<String> = None;
        let limit_str = LIST_PAGE_SIZE.to_string();
        for _ in 0..LIST_MAX_PAGES {
            let mut query: Vec<(&str, &str)> = vec![("limit", &limit_str)];
            if let Some(c) = cursor.as_deref() {
                query.push(("cursor", c));
            }
            let page: OrgMachinesPage = self
                .inner
                .fetch_json(RequestSpec::get(
                    &["orgs", self.inner.org_slug(), "machines"],
                    &query,
                    self.inner.config.max_attempts,
                ))
                .await
                .map_err(|f| f.error)?
                .unwrap_or_default();
            for machine in page.machines {
                let managed = machine
                    .machine
                    .config
                    .metadata
                    .as_ref()
                    .and_then(|meta| meta.get(&managed_key))
                    .is_some_and(|v| v == "true");
                if !managed {
                    continue;
                }
                sandboxes.push(self.inner.build_sandbox(
                    &machine.app_name,
                    &machine.machine.id,
                    map_machine_state(&machine.machine.state),
                ));
            }
            cursor = page.next_cursor.filter(|c| !c.is_empty());
            if cursor.is_none() {
                break;
            }
        }
        Ok(sandboxes)
    }

    async fn destroy(&self, id: &str) -> Result<(), SandboxError> {
        let (app, machine_id) = parse_sandbox_id(id)?;
        let mut private_routes = BTreeMap::new();
        let mut volume_ids = Vec::new();
        if let Ok(Some(machine)) = self.inner.read_machine(app, machine_id).await {
            let key = format!(
                "{}.{PRIVATE_ROUTES_METADATA_SUFFIX}",
                self.inner.config.metadata_prefix
            );
            private_routes = decode_private_routes(
                machine
                    .config
                    .metadata
                    .as_ref()
                    .and_then(|m| m.get(&key))
                    .map(String::as_str),
            );
            if !self.inner.app_per_project() {
                volume_ids = machine
                    .config
                    .mounts
                    .into_iter()
                    .flatten()
                    .filter_map(|m| m.volume)
                    .collect();
            }
        }

        self.inner
            .request_raw(RequestSpec {
                method: Method::DELETE,
                paths: &["apps", app, "machines", machine_id],
                query: &[("force", "true")],
                body: None,
                timeout: None,
                attempts: self.inner.config.max_attempts,
                null_on_not_found: true,
                extra_retry_statuses: &[],
                retry_filter: None,
            })
            .await
            .map_err(|f| f.error)?;

        if self.inner.app_per_project() {
            let app_result = self.destroy_app(app).await;
            self.inner
                .release_private_routes(&private_routes, self.inner.network_for(app).as_deref())
                .await;
            return app_result;
        }

        for volume_id in volume_ids {
            let _ = self
                .inner
                .request_raw(RequestSpec {
                    method: Method::DELETE,
                    paths: &["apps", app, "volumes", &volume_id],
                    query: &[],
                    body: None,
                    timeout: None,
                    attempts: self.inner.config.max_attempts,
                    null_on_not_found: true,
                    extra_retry_statuses: &[],
                    retry_filter: None,
                })
                .await;
        }
        self.inner
            .release_private_routes(&private_routes, self.inner.network_for(app).as_deref())
            .await;
        Ok(())
    }

    async fn activate(
        &self,
        id: &str,
        opts: Option<ActivateOptions>,
    ) -> Result<Arc<dyn Sandbox>, SandboxError> {
        let (app, machine_id) = parse_sandbox_id(id)?;
        let budget = opts
            .and_then(|o| o.wait_for_ready_ms)
            .filter(|&ms| ms > 0)
            .map(Duration::from_millis);
        match self
            .inner
            .request_raw(RequestSpec {
                method: Method::POST,
                paths: &["apps", app, "machines", machine_id, "start"],
                query: &[],
                body: None,
                timeout: None,
                attempts: self.inner.config.max_attempts,
                null_on_not_found: false,
                extra_retry_statuses: &[],
                retry_filter: None,
            })
            .await
        {
            Ok(_) => {}
            Err(failure) => {
                let state = self
                    .inner
                    .read_machine(app, machine_id)
                    .await
                    .ok()
                    .flatten()
                    .map(|m| m.state);
                match state.as_deref() {
                    Some("started") => {
                        return Ok(self.inner.build_sandbox(app, machine_id, Status::Running));
                    }
                    Some("starting") => {}
                    _ => return Err(failure.error),
                }
            }
        }
        if let Some(wait_budget) = budget {
            self.inner
                .wait_for_started_with_timeout(app, machine_id, wait_budget)
                .await?;
        } else {
            self.inner.wait_for_started(app, machine_id).await?;
        }
        Ok(self.inner.build_sandbox(app, machine_id, Status::Running))
    }

    async fn commit_template(
        &self,
        opts: CommitTemplateOptions,
    ) -> Result<SandboxTemplate, SandboxError> {
        let Some(ref store) = self.inner.config.template_store else {
            return Err(SandboxError::Unsupported);
        };
        let (app, machine_id) = parse_sandbox_id(&opts.sandbox_id)?;
        let app_owned = app.to_owned();
        let machine_owned = machine_id.to_owned();
        self.inner.start_machine(&app_owned, &machine_owned).await?;
        let inner = Arc::clone(&self.inner);
        let timeout_ms = self.inner.config.template_transfer_timeout_ms;
        commit_template_impl(
            store.as_ref(),
            opts,
            self.inner.config.template_presign_expiry_seconds,
            self.inner.config.template_max_archive_bytes,
            move |cmd| async move {
                let raw = MachineRawExec {
                    inner,
                    app: app_owned,
                    machine_id: machine_owned,
                };
                exec_command(
                    &raw,
                    &cmd,
                    Some(&ExecOptions {
                        cwd: Some("/".to_owned()),
                        timeout: Some(timeout_ms),
                        ..ExecOptions::default()
                    }),
                    "/",
                )
                .await
            },
        )
        .await
    }

    async fn get_template(&self, id: &str) -> Result<Option<SandboxTemplate>, SandboxError> {
        let Some(ref store) = self.inner.config.template_store else {
            return Err(SandboxError::Unsupported);
        };
        get_template_impl(
            store.as_ref(),
            id,
            self.inner.config.template_transfer_timeout_ms,
        )
        .await
    }

    async fn list_templates(
        &self,
        opts: Option<ListTemplatesOptions>,
    ) -> Result<Vec<SandboxTemplate>, SandboxError> {
        let Some(ref store) = self.inner.config.template_store else {
            return Err(SandboxError::Unsupported);
        };
        list_templates_impl(
            store.as_ref(),
            opts,
            self.inner.config.template_transfer_timeout_ms,
        )
        .await
    }

    async fn remove_template(&self, id: &str) -> Result<(), SandboxError> {
        let Some(ref store) = self.inner.config.template_store else {
            return Err(SandboxError::Unsupported);
        };
        remove_template_impl(
            store.as_ref(),
            id,
            self.inner.config.template_transfer_timeout_ms,
        )
        .await
    }

    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError> {
        SandboxInventory::describe(self, id).await
    }

    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        SandboxInventory::find(self, query).await
    }

    async fn verify_egress(&self) -> Result<EgressVerdict, SandboxError> {
        let targets = match &self.inner.config.egress_probe_targets {
            Some(list) => parse_egress_probe_target_entries(list.iter().map(String::as_str)),
            None => parse_egress_probe_targets(Some(DEFAULT_EGRESS_PROBE_TARGETS)),
        };
        if targets.is_empty() {
            return Ok(EgressVerdict {
                state: EgressFilterState::Inconclusive,
                detail: "No valid literal ip:port egress probe targets configured.".into(),
                remediation: Some(
                    "Configure literal ip:port targets in SANDBOX_EGRESS_PROBE_TARGETS.".into(),
                ),
            });
        }
        let policy_ports = self.inner.egress_allowed_ports();
        let probe_suffix = format!(
            "probe-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos() as u64)
                % 1_000_000_000
        );
        let app = match &self.inner.config.scope {
            Scope::App(app) => app.clone(),
            Scope::Organization { app_prefix, .. } => {
                app_name_for_project(app_prefix, &probe_suffix)?
            }
        };
        let (_, created_app) = self.inner.ensure_app(&app, false).await?;
        let probe_image = self
            .inner
            .config
            .egress_probe_image
            .clone()
            .unwrap_or_else(|| self.inner.config.base_image.clone());
        let mut metadata: BTreeMap<String, String> = BTreeMap::new();
        metadata.insert(
            format!("{}.managed", self.inner.config.metadata_prefix),
            "true".to_owned(),
        );
        metadata.insert(
            format!("{}.egressProbe", self.inner.config.metadata_prefix),
            "true".to_owned(),
        );
        let machine_body = json_value!({
            "region": self.inner.config.region,
            "config": {
                "image": probe_image,
                "metadata": metadata,
                "guest": { "cpus": 1, "cpu_kind": "shared", "memory_mb": PROBE_MEMORY_MB },
                "restart": { "policy": "no" },
                "auto_destroy": true,
                "init": { "exec": ["sleep", PROBE_LIFETIME_SECONDS.to_string()] }
            }
        });
        let created = self
            .inner
            .fetch_json::<Machine>(RequestSpec {
                method: Method::POST,
                paths: &["apps", &app, "machines"],
                query: &[],
                body: Some(&machine_body),
                timeout: None,
                attempts: MACHINE_CREATE_ATTEMPTS.max(self.inner.config.max_attempts),
                null_on_not_found: false,
                extra_retry_statuses: &[404],
                retry_filter: None,
            })
            .await;

        let verdict = match created {
            Ok(Some(machine)) => {
                let probe_res = async {
                    self.inner.wait_for_started(&app, &machine.id).await?;
                    let cmd = build_egress_probe_command(
                        &targets,
                        self.inner.config.egress_probe_timeout_ms,
                    );
                    let timeout_s = self.inner.config.egress_probe_timeout_ms.div_ceil(1000)
                        + PROBE_EXEC_HEADROOM_SECONDS;
                    let raw = MachineRawExec {
                        inner: Arc::clone(&self.inner),
                        app: app.clone(),
                        machine_id: machine.id.clone(),
                    };
                    exec_command(
                        &raw,
                        &cmd,
                        Some(&ExecOptions {
                            cwd: Some("/".into()),
                            timeout: Some(timeout_s * 1000),
                            env: Some(BTreeMap::from([
                                ("HTTP_PROXY".into(), String::new()),
                                ("HTTPS_PROXY".into(), String::new()),
                                ("http_proxy".into(), String::new()),
                                ("https_proxy".into(), String::new()),
                            ])),
                        }),
                        "/",
                    )
                    .await
                }
                .await;
                let applied = self.inner.read_applied_policy_ports(&app).await;
                let _ = self
                    .inner
                    .request_raw(RequestSpec {
                        method: Method::DELETE,
                        paths: &["apps", &app, "machines", &machine.id],
                        query: &[("force", "true")],
                        body: None,
                        timeout: None,
                        attempts: self.inner.config.max_attempts,
                        null_on_not_found: true,
                        extra_retry_statuses: &[],
                        retry_filter: None,
                    })
                    .await;
                match probe_res {
                    Ok(exec_res) => verdict_for_probe_exit(
                        exec_res.exit_code,
                        &EgressProbeContext {
                            app: app.clone(),
                            targets,
                            policy_ports,
                            applied_policy_ports: applied,
                        },
                    ),
                    Err(err) => EgressVerdict {
                        state: EgressFilterState::Inconclusive,
                        detail: format!("Fly egress probe failed in app \"{app}\": {err}"),
                        remediation: Some(
                            "Check probe Machine startup and Fly API connectivity.".into(),
                        ),
                    },
                }
            }
            Ok(None) | Err(_) => EgressVerdict {
                state: EgressFilterState::Inconclusive,
                detail: format!("Failed to provision Fly egress probe Machine in app \"{app}\"."),
                remediation: Some("Verify Fly API token permissions and probe image.".into()),
            },
        };

        if created_app {
            let _ = self
                .inner
                .request_raw(RequestSpec {
                    method: Method::DELETE,
                    paths: &["apps", &app],
                    query: &[],
                    body: None,
                    timeout: None,
                    attempts: self.inner.config.max_attempts,
                    null_on_not_found: true,
                    extra_retry_statuses: &[],
                    retry_filter: None,
                })
                .await;
        }
        Ok(verdict)
    }
}

impl FlyMachineSandbox {
    fn set_status(&self, next: Status) {
        if let Ok(mut guard) = self.status.write() {
            *guard = next;
        }
    }

    fn raw_exec(&self) -> MachineRawExec {
        MachineRawExec {
            inner: Arc::clone(&self.inner),
            app: self.app.clone(),
            machine_id: self.machine_id.clone(),
        }
    }
}

#[async_trait]
impl Sandbox for FlyMachineSandbox {
    fn id(&self) -> &str {
        &self.id
    }

    fn status(&self) -> Status {
        self.status
            .read()
            .map(|guard| *guard)
            .unwrap_or(Status::Stopped)
    }

    fn preview_url(&self) -> Option<String> {
        Some(
            self.inner
                .render_preview_url(&self.app, &self.machine_id, None),
        )
    }

    async fn start(&self) -> Result<(), SandboxError> {
        self.inner
            .start_machine(&self.app, &self.machine_id)
            .await?;
        self.set_status(Status::Running);
        Ok(())
    }

    async fn stop(&self) -> Result<(), SandboxError> {
        self.inner
            .request_raw(RequestSpec {
                method: Method::POST,
                paths: &["apps", &self.app, "machines", &self.machine_id, "stop"],
                query: &[],
                body: None,
                timeout: None,
                attempts: self.inner.config.max_attempts,
                null_on_not_found: false,
                extra_retry_statuses: &[],
                retry_filter: None,
            })
            .await
            .map_err(|f| f.error)?;
        self.set_status(Status::Stopped);
        Ok(())
    }

    async fn sleep(&self) -> Result<(), SandboxError> {
        self.inner
            .request_raw(RequestSpec {
                method: Method::POST,
                paths: &["apps", &self.app, "machines", &self.machine_id, "suspend"],
                query: &[],
                body: None,
                timeout: None,
                attempts: self.inner.config.max_attempts,
                null_on_not_found: false,
                extra_retry_statuses: &[],
                retry_filter: None,
            })
            .await
            .map_err(|f| f.error)?;
        self.set_status(Status::Sleeping);
        Ok(())
    }

    async fn wake(&self) -> Result<(), SandboxError> {
        self.inner
            .start_machine(&self.app, &self.machine_id)
            .await?;
        self.set_status(Status::Running);
        Ok(())
    }

    async fn exec(
        &self,
        command: &str,
        opts: Option<ExecOptions>,
    ) -> Result<ExecResult, SandboxError> {
        let raw = self.raw_exec();
        exec_command(&raw, command, opts.as_ref(), WORKSPACE_PATH).await
    }

    async fn read_file(&self, path: &str) -> Result<String, SandboxError> {
        let result = self
            .exec(
                &format!("cat {}", shell_quote(path)),
                Some(ExecOptions {
                    timeout: Some(FILE_OP_TIMEOUT_MS),
                    ..ExecOptions::default()
                }),
            )
            .await?;
        if result.exit_code != 0 {
            return Err(SandboxError::Io(format!(
                "Failed to read {path}: {}",
                result.stderr
            )));
        }
        Ok(result.stdout)
    }

    async fn read_file_bytes(&self, path: &str) -> Result<Vec<u8>, SandboxError> {
        let result = self
            .exec(
                &format!("base64 -w0 {}", shell_quote(path)),
                Some(ExecOptions {
                    timeout: Some(FILE_OP_TIMEOUT_MS),
                    ..ExecOptions::default()
                }),
            )
            .await?;
        if result.exit_code != 0 {
            return Err(SandboxError::Io(format!(
                "Failed to read {path}: {}",
                result.stderr
            )));
        }
        base64_decode(&result.stdout)
    }

    async fn write_file(&self, path: &str, content: &str) -> Result<(), SandboxError> {
        self.write_file_bytes(path, content.as_bytes()).await
    }

    async fn write_file_bytes(&self, path: &str, content: &[u8]) -> Result<(), SandboxError> {
        let encoded = base64_encode(content);
        let quoted = shell_quote(path);
        let first_end = WRITE_CHUNK_BASE64.min(encoded.len());
        let first_chunk = &encoded[..first_end];
        let first_res = self
            .exec(
                &format!(
                    "mkdir -p \"$(dirname {quoted})\" && printf %s {} | base64 -d > {quoted}",
                    shell_quote(first_chunk)
                ),
                Some(ExecOptions {
                    timeout: Some(FILE_OP_TIMEOUT_MS),
                    ..ExecOptions::default()
                }),
            )
            .await?;
        if first_res.exit_code != 0 {
            return Err(SandboxError::Io(format!(
                "Failed to write {path}: {}",
                first_res.stderr
            )));
        }
        let mut offset = first_end;
        while offset < encoded.len() {
            let end = (offset + WRITE_CHUNK_BASE64).min(encoded.len());
            let chunk = &encoded[offset..end];
            let res = self
                .exec(
                    &format!("printf %s {} | base64 -d >> {quoted}", shell_quote(chunk)),
                    Some(ExecOptions {
                        timeout: Some(FILE_OP_TIMEOUT_MS),
                        ..ExecOptions::default()
                    }),
                )
                .await?;
            if res.exit_code != 0 {
                return Err(SandboxError::Io(format!(
                    "Failed to write {path}: {}",
                    res.stderr
                )));
            }
            offset = end;
        }
        Ok(())
    }

    async fn read_dir(&self, path: &str) -> Result<Vec<DirEntry>, SandboxError> {
        let dir_path = if path.ends_with('/') {
            path.to_owned()
        } else {
            format!("{path}/")
        };
        let result = self
            .exec(
                &format!("ls -la --time-style=+%s {}", shell_quote(&dir_path)),
                Some(ExecOptions {
                    timeout: Some(FILE_OP_TIMEOUT_MS),
                    ..ExecOptions::default()
                }),
            )
            .await?;
        if result.exit_code != 0 {
            return Err(SandboxError::Io(format!(
                "Failed to list {path}: {}",
                result.stderr
            )));
        }
        Ok(parse_ls_output(&result.stdout))
    }

    async fn delete_file(&self, path: &str) -> Result<(), SandboxError> {
        let result = self
            .exec(
                &format!("rm -rf {}", shell_quote(path)),
                Some(ExecOptions {
                    timeout: Some(FILE_OP_TIMEOUT_MS),
                    ..ExecOptions::default()
                }),
            )
            .await?;
        if result.exit_code != 0 {
            return Err(SandboxError::Io(format!(
                "Failed to delete {path}: {}",
                result.stderr
            )));
        }
        Ok(())
    }

    fn get_preview_url(&self, port: Option<u16>) -> Option<String> {
        Some(
            self.inner
                .render_preview_url(&self.app, &self.machine_id, port),
        )
    }

    fn on_file_change(&self, _callback: FileChangeCallback) {
        // Not supported by Fly Machines API (no filesystem event stream).
    }

    fn supports(&self, capability: SandboxCapability) -> bool {
        matches!(
            capability,
            SandboxCapability::ReadFileBytes
                | SandboxCapability::WriteFileBytes
                | SandboxCapability::SetIdleAction
                | SandboxCapability::ExportFiles
                | SandboxCapability::ImportFiles
                | SandboxCapability::ImportFilesFrom
        )
    }

    async fn set_idle_action(&self, action: SandboxIdleAction) -> Result<(), SandboxError> {
        let status = self
            .inner
            .apply_idle_action(&self.app, &self.machine_id, action, None)
            .await?;
        self.set_status(status);
        Ok(())
    }

    async fn export_files(
        &self,
        opts: &SandboxArchiveExportOptions,
    ) -> Result<Vec<u8>, SandboxError> {
        if opts.max_bytes == 0 || opts.timeout_ms == 0 {
            return Err(SandboxError::InvalidConfiguration);
        }
        let tmp = format!("/tmp/mol-export-{}.tar", next_lease_id());
        let quoted = shell_quote(&tmp);
        let cmd = format!("tar -cf {quoted} -C / workspace");
        let res = self
            .exec(
                &cmd,
                Some(ExecOptions {
                    cwd: Some("/".to_owned()),
                    timeout: Some(opts.timeout_ms),
                    ..ExecOptions::default()
                }),
            )
            .await?;
        if res.exit_code != 0 {
            let _ = self.delete_file(&tmp).await;
            return Err(SandboxError::ExecutionFailed(format!(
                "Fly export_files tar failed (exit {}): {}",
                res.exit_code,
                res.stderr.trim()
            )));
        }
        let data_res = self.read_file_bytes(&tmp).await;
        let _ = self.delete_file(&tmp).await;
        let data = data_res?;
        let limit = opts.max_archive_bytes.unwrap_or(opts.max_bytes);
        if (data.len() as u64) > limit {
            return Err(SandboxError::InvalidConfiguration);
        }
        Ok(data)
    }

    async fn import_files(
        &self,
        archive: &[u8],
        opts: &SandboxDirectTransferOptions,
    ) -> Result<(), SandboxError> {
        if opts.cancellation.is_cancelled() {
            return Err(SandboxError::Timeout);
        }
        let max_archive = opts.max_archive_bytes.unwrap_or(opts.max_bytes);
        if (archive.len() as u64) > max_archive {
            return Err(SandboxError::InvalidConfiguration);
        }
        let is_gzip = archive.len() >= 2 && archive[0] == 0x1f && archive[1] == 0x8b;
        let tar_flag = if is_gzip { "-xzf" } else { "-xf" };
        let ext = if is_gzip { "tar.gz" } else { "tar" };
        let timeout = Some(opts.timeout_ms.max(1));

        if let Some(ref store) = self.inner.config.template_store {
            let prefix = store.prefix().trim_matches('/');
            let key = if prefix.is_empty() {
                format!("imports/{}.{ext}", next_lease_id())
            } else {
                format!("{prefix}/imports/{}.{ext}", next_lease_id())
            };
            let content_type = if is_gzip {
                "application/gzip"
            } else {
                "application/x-tar"
            };
            store
                .put_bytes(&key, archive.to_vec(), content_type)
                .await?;
            let pull_res: Result<(), SandboxError> = async {
                let get_url = store
                    .presign_get(&key, self.inner.config.template_presign_expiry_seconds)
                    .await?;
                let mut cmd = format!(
                    "set -eu; tmp=$(mktemp /tmp/mol-import-XXXXXX.{ext}); trap 'rm -f \"$tmp\"' EXIT; \
                     curl -fsS --max-filesize {max_archive} -o \"$tmp\" {}; \
                     tar {tar_flag} \"$tmp\" -C {WORKSPACE_PATH} --no-same-owner --no-same-permissions",
                    shell_quote(&get_url)
                );
                if let Some(ref hook) = opts.after_extract
                    && !hook.trim().is_empty()
                {
                    cmd.push_str("; ");
                    cmd.push_str(hook);
                }
                let res = self
                    .exec(
                        &cmd,
                        Some(ExecOptions {
                            cwd: Some(WORKSPACE_PATH.to_owned()),
                            timeout,
                            ..ExecOptions::default()
                        }),
                    )
                    .await?;
                if res.exit_code != 0 {
                    return Err(SandboxError::ExecutionFailed(format!(
                        "Fly store-backed import_files failed (exit {}): {}",
                        res.exit_code,
                        res.stderr.trim()
                    )));
                }
                Ok(())
            }
            .await;
            let _ = store.remove(&[key]).await;
            return pull_res;
        }

        let tmp = format!("/tmp/mol-import-{}.{ext}", next_lease_id());
        self.write_file_bytes(&tmp, archive).await?;
        let mut cmd = format!(
            "mkdir -p {WORKSPACE_PATH} && tar {tar_flag} {} -C {WORKSPACE_PATH} --no-same-owner --no-same-permissions",
            shell_quote(&tmp)
        );
        if let Some(ref hook) = opts.after_extract
            && !hook.trim().is_empty()
        {
            cmd.push_str(" && ");
            cmd.push_str(hook);
        }
        let res = self
            .exec(
                &cmd,
                Some(ExecOptions {
                    cwd: Some(WORKSPACE_PATH.to_owned()),
                    timeout,
                    ..ExecOptions::default()
                }),
            )
            .await;
        let _ = self.delete_file(&tmp).await;
        let res = res?;
        if res.exit_code != 0 {
            return Err(SandboxError::ExecutionFailed(format!(
                "Fly exec-staged import_files failed (exit {}): {}",
                res.exit_code,
                res.stderr.trim()
            )));
        }
        Ok(())
    }

    async fn import_files_from(
        &self,
        source_url: &SecretValue,
        opts: &SandboxDirectTransferOptions,
    ) -> Result<(), SandboxError> {
        if opts.cancellation.is_cancelled() {
            return Err(SandboxError::Timeout);
        }
        let parsed =
            Url::parse(source_url.expose()).map_err(|_| SandboxError::InvalidConfiguration)?;
        if !secure_endpoint(&parsed) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let max_archive = opts.max_archive_bytes.unwrap_or(opts.max_bytes);
        if max_archive == 0 || opts.timeout_ms == 0 {
            return Err(SandboxError::InvalidConfiguration);
        }
        let mut script = format!(
            "set -eu; tmp=$(mktemp /tmp/mol-direct-XXXXXX.tar.gz); trap 'rm -f \"$tmp\"' EXIT; \
             curl -fsS --max-filesize {max_archive} -o \"$tmp\" {} || exit 75; \
             size=$(wc -c < \"$tmp\"); [ \"$size\" -le {max_archive} ] || exit 65; \
             tar -tzf \"$tmp\" | while IFS= read -r entry; do case \"$entry\" in /*|*../*|..|*/..) exit 66;; esac; done; \
             mkdir -p {WORKSPACE_PATH}; tar -xzf \"$tmp\" -C {WORKSPACE_PATH} --no-same-owner --no-same-permissions",
            shell_quote(source_url.expose())
        );
        if let Some(ref hook) = opts.after_extract
            && !hook.trim().is_empty()
        {
            script.push_str("; ");
            script.push_str(hook);
        }
        let res = self
            .exec(
                &script,
                Some(ExecOptions {
                    cwd: Some(WORKSPACE_PATH.to_owned()),
                    timeout: Some(opts.timeout_ms),
                    ..ExecOptions::default()
                }),
            )
            .await?;
        match res.exit_code {
            0 => Ok(()),
            65 => Err(SandboxError::InvalidConfiguration),
            66 => Err(SandboxError::InvalidConfiguration),
            code => Err(SandboxError::ExecutionFailed(format!(
                "Fly direct import_files_from failed (exit {code}): {}",
                res.stderr.trim()
            ))),
        }
    }

    async fn apply_network(&self, _allow_out: &[String]) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn keep_alive(&self, _timeout: Duration) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }
}

fn parse_ls_output(stdout: &str) -> Vec<DirEntry> {
    let mut entries = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("total ") {
            continue;
        }
        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        if parts.len() < 7 {
            continue;
        }
        let raw_name = parts[6..].join(" ");
        if raw_name == "." || raw_name == ".." {
            continue;
        }
        let is_dir = trimmed.starts_with('d');
        let is_symlink = trimmed.starts_with('l');
        let size = parts[4].parse::<u64>().ok();
        let (name, symlink_target) = if is_symlink {
            if let Some((left, right)) = raw_name.split_once(" -> ") {
                (left.to_owned(), Some(right.to_owned()))
            } else {
                (raw_name, None)
            }
        } else {
            (raw_name, None)
        };
        entries.push(DirEntry {
            name,
            entry_type: if is_dir {
                DirEntryType::Directory
            } else {
                DirEntryType::File
            },
            size: if is_dir { None } else { size },
            symlink_target,
        });
    }
    entries
}

fn cpu_kind_str(kind: CpuKind) -> &'static str {
    match kind {
        CpuKind::Shared => "shared",
        CpuKind::Performance => "performance",
    }
}

fn restart_policy_str(policy: RestartPolicy) -> &'static str {
    match policy {
        RestartPolicy::No => "no",
        RestartPolicy::OnFailure => "on-failure",
        RestartPolicy::Always => "always",
    }
}

fn idle_action_str(action: SandboxIdleAction) -> &'static str {
    match action {
        SandboxIdleAction::Off => "off",
        SandboxIdleAction::Stop => "stop",
        SandboxIdleAction::Suspend => "suspend",
    }
}

fn label(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name.as_bytes()[name.len() - 1].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn machine_id(id: &str) -> bool {
    id.len() == 14
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

#[derive(Deserialize)]
struct Apps {
    apps: Vec<App>,
    total_apps: Option<usize>,
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
struct App {
    name: String,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct MachineGuest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cpus: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cpu_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    memory_mb: Option<u64>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct MachineMount {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    volume: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    path: String,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct MachineServicePort {
    port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    handlers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    force_https: Option<bool>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct MachineService {
    protocol: String,
    internal_port: u16,
    ports: Vec<MachineServicePort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    autostart: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    autostop: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    min_machines_running: Option<u32>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct MachineRestart {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    policy: Option<String>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct MachineInit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    exec: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    entrypoint: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cmd: Option<Vec<String>>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct MachineConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    env: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    metadata: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    guest: Option<MachineGuest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mounts: Option<Vec<MachineMount>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    services: Option<Vec<MachineService>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    restart: Option<MachineRestart>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auto_destroy: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    init: Option<MachineInit>,
}

#[derive(Deserialize)]
struct Machine {
    id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    state: String,
    #[serde(default)]
    region: Option<String>,
    created_at: Option<String>,
    #[serde(default)]
    config: MachineConfig,
    #[serde(default)]
    events: Vec<MachineEvent>,
}

#[derive(Deserialize)]
struct MachineEvent {
    #[serde(default, rename = "type")]
    kind: String,
    timestamp: Option<i64>,
}

#[derive(Deserialize)]
struct OrgMachine {
    app_name: String,
    #[serde(flatten)]
    machine: Machine,
}

#[derive(Default, Deserialize)]
struct OrgMachinesPage {
    #[serde(default)]
    machines: Vec<OrgMachine>,
    #[serde(default)]
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
struct FlyVolume {
    id: String,
    name: String,
    #[serde(default)]
    state: Option<String>,
}
