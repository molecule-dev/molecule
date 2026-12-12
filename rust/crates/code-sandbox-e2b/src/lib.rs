//! E2B control-plane lifecycle, guest `envd` operations, and passive inventory.

mod guest;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
pub use guest::E2bSpawnHandle;
use guest::{GuestClient, GuestState, next_nonce};
use http::{HeaderName, Method, StatusCode};
use molecule_api::{
    code_sandbox::{
        CommitTemplateOptions, Descriptor, DirEntry, EgressFilterState, EgressVerdict, ExecOptions,
        ExecResult, FileChangeCallback, HibernationOutcome, ListTemplatesOptions,
        ListVolumesOptions, ProductionHostingCapabilities, ProviderCapability, Query, Sandbox,
        SandboxArchiveDownload, SandboxArchiveExportOptions, SandboxCapability, SandboxConfig,
        SandboxDirectTransferOptions, SandboxError, SandboxIdleAction, SandboxInventory,
        SandboxProvider, SandboxTemplate, SpawnHandle, SpawnOptions, Status, VolumeInfo,
    },
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use serde::{Deserialize, Serialize};
use url::Url;

/// Default preview port (`5173`, matching the Vite dev server).
pub const DEFAULT_PREVIEW_PORT: u16 = 5173;
/// Default E2B preview domain.
pub const DEFAULT_PREVIEW_DOMAIN: &str = "e2b.app";
/// Catch-all IPv4 CIDR used to enforce deny-by-default egress policies.
pub const ALL_TRAFFIC_CIDR: &str = "0.0.0.0/0";

const EGRESS_PROBE_ALLOW: &str = "registry.npmjs.org";
const EGRESS_PROBE_DENY: &str = "example.com";
const EGRESS_PROBE_RAW_IP: &str = "1.1.1.1";

/// Non-public IPv4 ranges denied under an open-internet E2B network policy.
pub const NON_PUBLIC_IPV4_CIDRS: [&str; 13] = [
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.0.2.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "198.51.100.0/24",
    "203.0.113.0/24",
    "224.0.0.0/4",
    "240.0.0.0/4",
];

/// E2B sandboxes are bounded-lifetime dev sandboxes, not long-lived routable production hosts.
pub const HOSTING_CAPABILITIES: ProductionHostingCapabilities = ProductionHostingCapabilities {
    long_lived: false,
    routable: false,
};

/// The three curl `%{http_code}` outputs observed by an egress verification probe.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EgressProbeCodes {
    pub allowed: String,
    pub denied_host: String,
    pub denied_ip: String,
}

/// Classify observed curl status codes into an [`EgressVerdict`].
pub fn classify_egress_probe(codes: &EgressProbeCodes) -> EgressVerdict {
    fn answered(code: &str) -> bool {
        let bytes = code.as_bytes();
        bytes.len() == 3
            && (b'1'..=b'5').contains(&bytes[0])
            && bytes[1].is_ascii_digit()
            && bytes[2].is_ascii_digit()
    }
    fn blocked(code: &str) -> bool {
        code.is_empty() || code.bytes().all(|byte| byte == b'0')
    }
    if answered(&codes.denied_host) || answered(&codes.denied_ip) {
        return EgressVerdict {
            state: EgressFilterState::Open,
            detail: format!(
                "Non-allow-listed egress was reachable (host={}, rawIP={}, allowed={}).",
                codes.denied_host, codes.denied_ip, codes.allowed
            ),
            remediation: Some(
                "Ensure updateNetwork applies allowOut + denyOut:[0.0.0.0/0]; check the E2B account supports network policy."
                    .to_owned(),
            ),
        };
    }
    if !answered(&codes.allowed) {
        return EgressVerdict {
            state: EgressFilterState::Inconclusive,
            detail: format!(
                "probe sandbox had no network (allowed={}; host={}, rawIP={}).",
                codes.allowed, codes.denied_host, codes.denied_ip
            ),
            remediation: Some(
                "The allow-listed control host did not answer, so the probe observed nothing. Check the sandbox template / E2B networking."
                    .to_owned(),
            ),
        };
    }
    if blocked(&codes.denied_host) && blocked(&codes.denied_ip) {
        return EgressVerdict {
            state: EgressFilterState::Filtered,
            detail: format!(
                "deny-by-default verified: registry.npmjs.org={} reachable; example.com={} and raw IP={} blocked.",
                codes.allowed, codes.denied_host, codes.denied_ip
            ),
            remediation: None,
        };
    }
    EgressVerdict {
        state: EgressFilterState::Inconclusive,
        detail: format!(
            "Egress probe output was unreadable (host={}, rawIP={}, allowed={}).",
            codes.denied_host, codes.denied_ip, codes.allowed
        ),
        remediation: None,
    }
}

/// Network policy update payload for E2B sandboxes.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkPolicy {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub allow_out: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub deny_out: Vec<String>,
}

impl NetworkPolicy {
    pub fn deny_by_default(allow_out: Vec<String>) -> Self {
        Self {
            allow_out,
            deny_out: vec![ALL_TRAFFIC_CIDR.to_owned()],
        }
    }

    pub fn public_internet_only() -> Self {
        Self {
            allow_out: Vec::new(),
            deny_out: NON_PUBLIC_IPV4_CIDRS
                .iter()
                .map(|cidr| (*cidr).to_owned())
                .collect(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct E2bConfig {
    pub base_url: String,
    pub default_template: String,
    pub timeout: Duration,
    pub lifetime_seconds: u32,
    pub sandbox_domain: String,
    pub guest_url: Option<String>,
    pub default_preview_port: u16,
    pub default_allow_out: Vec<String>,
}

impl Default for E2bConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.e2b.app".to_owned(),
            default_template: "base".to_owned(),
            timeout: Duration::from_secs(30),
            lifetime_seconds: 3600,
            sandbox_domain: DEFAULT_PREVIEW_DOMAIN.to_owned(),
            guest_url: None,
            default_preview_port: DEFAULT_PREVIEW_PORT,
            default_allow_out: Vec::new(),
        }
    }
}

struct E2bInner {
    client: ServiceClient,
    default_template: String,
    timeout: Duration,
    lifetime_seconds: u32,
    sandbox_domain: String,
    guest_url: Option<String>,
    default_preview_port: u16,
    default_allow_out: Vec<String>,
    guest_cache: Mutex<HashMap<String, GuestState>>,
}

#[derive(Clone)]
pub struct E2b {
    inner: Arc<E2bInner>,
}

#[derive(Clone, Debug, Default)]
pub struct CreateSandbox {
    pub project_id: String,
    pub template_id: Option<String>,
    pub env: BTreeMap<String, SecretValue>,
    pub labels: BTreeMap<String, String>,
    pub volume_name: Option<String>,
    pub volume_mount_path: Option<String>,
    /// Discard this disposable sandbox at its deadline. By default E2B
    /// preserves memory and disk so an unattended project can be resumed.
    pub discard_at_timeout: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedSandbox {
    #[serde(rename = "sandboxID")]
    pub id: String,
    pub domain: Option<String>,
    pub envd_version: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreatedSandboxWire {
    #[serde(rename = "sandboxID")]
    id: String,
    domain: Option<String>,
    envd_version: Option<String>,
    envd_access_token: Option<String>,
}

impl CreatedSandboxWire {
    fn into_public(self) -> (CreatedSandbox, Option<SecretValue>) {
        let token = self
            .envd_access_token
            .filter(|v| !v.is_empty())
            .map(SecretValue::new);
        (
            CreatedSandbox {
                id: self.id,
                domain: self.domain,
                envd_version: self.envd_version,
            },
            token,
        )
    }
}

impl E2bInner {
    fn remember_guest(&self, id: &str, state: GuestState) {
        if let Ok(mut guard) = self.guest_cache.lock() {
            guard.insert(id.to_owned(), state);
        }
    }

    fn cached_guest(&self, id: &str) -> Option<GuestState> {
        self.guest_cache
            .lock()
            .ok()
            .and_then(|guard| guard.get(id).cloned())
    }

    fn forget_guest(&self, id: &str) {
        if let Ok(mut guard) = self.guest_cache.lock() {
            guard.remove(id);
        }
    }

    fn build_guest_state(
        &self,
        id: &str,
        domain: Option<&str>,
        token: Option<SecretValue>,
        envd_version: Option<String>,
    ) -> GuestState {
        let previous = self.cached_guest(id);
        let merged_token = token.or_else(|| previous.as_ref().and_then(|s| s.token.clone()));
        let merged_version =
            envd_version.or_else(|| previous.as_ref().and_then(|s| s.envd_version.clone()));
        let state = GuestState::new(
            id,
            self.guest_url.as_deref(),
            &self.sandbox_domain,
            domain,
            merged_token,
            merged_version,
        );
        self.remember_guest(id, state.clone());
        state
    }

    async fn create_wire(
        &self,
        options: &CreateSandbox,
        idempotency_key: &str,
    ) -> Result<(CreatedSandbox, GuestState), SandboxError> {
        let template = options
            .template_id
            .as_deref()
            .unwrap_or(&self.default_template);
        if options.project_id.is_empty() || idempotency_key.is_empty() || template.is_empty() {
            return Err(SandboxError::InvalidConfiguration);
        }
        let volume_mounts = if let Some(name) = options.volume_name.as_deref() {
            let path = options
                .volume_mount_path
                .as_deref()
                .filter(|path| path.starts_with('/') && *path != "/")
                .ok_or(SandboxError::MissingVolumeMount)?;
            vec![VolumeMount { name, path }]
        } else {
            Vec::new()
        };
        let mut metadata = options.labels.clone();
        metadata.insert("projectId".to_owned(), options.project_id.clone());
        let data = CreateWire {
            template,
            metadata,
            env_vars: options
                .env
                .iter()
                .map(|(key, value)| (key.as_str(), value.expose()))
                .collect(),
            timeout: self.lifetime_seconds,
            allow_internet_access: false,
            network: Network {
                allow_public_traffic: false,
            },
            auto_pause: !options.discard_at_timeout,
            auto_pause_memory: (!options.discard_at_timeout).then_some(true),
            auto_resume: AutoResume { enabled: false },
            volume_mounts,
        };
        let request = self
            .client
            .request(Method::POST, &["v2", "sandboxes"])?
            .header("idempotency-key", idempotency_key)
            .json(&data);
        let wire: CreatedSandboxWire = json(accepted(send(request).await?)?).await?;
        if wire.id.is_empty() {
            return Err(HttpError::InvalidResponse.into());
        }
        let (created, token) = wire.into_public();
        let guest = self.build_guest_state(
            &created.id,
            created.domain.as_deref(),
            token,
            created.envd_version.clone(),
        );
        Ok((created, guest))
    }

    async fn connect_wire(
        &self,
        id: &str,
        timeout_seconds: Option<u32>,
    ) -> Result<(CreatedSandbox, GuestState), SandboxError> {
        if id.is_empty() || timeout_seconds == Some(0) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let mut request = self
            .client
            .request(Method::POST, &["sandboxes", id, "connect"])?;
        if let Some(timeout) = timeout_seconds {
            request = request.json(&ConnectWire { timeout });
        }
        let response = send(request).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SandboxError::NotFound);
        }
        let wire: CreatedSandboxWire = json(accepted(response)?).await?;
        if wire.id.is_empty() {
            return Err(HttpError::InvalidResponse.into());
        }
        let (created, token) = wire.into_public();
        let guest = self.build_guest_state(
            &created.id,
            created.domain.as_deref(),
            token,
            created.envd_version.clone(),
        );
        Ok((created, guest))
    }

    async fn destroy_id(&self, id: &str) -> Result<(), SandboxError> {
        let response = send(self.client.request(Method::DELETE, &["sandboxes", id])?).await?;
        if response.status() != StatusCode::NOT_FOUND {
            accepted(response)?;
        }
        self.forget_guest(id);
        Ok(())
    }

    async fn pause_id(&self, id: &str) -> Result<bool, SandboxError> {
        if id.is_empty() {
            return Err(SandboxError::InvalidConfiguration);
        }
        let response = send(
            self.client
                .request(Method::POST, &["sandboxes", id, "pause"])?,
        )
        .await?;
        match response.status() {
            StatusCode::CONFLICT => Ok(false),
            StatusCode::NOT_FOUND => Err(SandboxError::NotFound),
            _ => {
                accepted(response)?;
                Ok(true)
            }
        }
    }

    async fn set_timeout_id(&self, id: &str, timeout_seconds: u32) -> Result<(), SandboxError> {
        if id.is_empty() || timeout_seconds == 0 {
            return Err(SandboxError::InvalidConfiguration);
        }
        let request = self
            .client
            .request(Method::POST, &["sandboxes", id, "timeout"])?
            .json(&ConnectWire {
                timeout: timeout_seconds,
            });
        let response = send(request).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SandboxError::NotFound);
        }
        accepted(response)?;
        Ok(())
    }

    async fn update_network_id(
        &self,
        id: &str,
        allow_out: &[String],
        open: bool,
    ) -> Result<(), SandboxError> {
        if id.is_empty() {
            return Err(SandboxError::InvalidConfiguration);
        }
        if !open && allow_out.is_empty() {
            return Ok(());
        }
        let policy = if open {
            NetworkPolicy::public_internet_only()
        } else {
            NetworkPolicy::deny_by_default(allow_out.to_vec())
        };
        let request = self
            .client
            .request(Method::PATCH, &["sandboxes", id, "network"])?
            .json(&policy);
        let response = send(request).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SandboxError::NotFound);
        }
        accepted(response)?;
        Ok(())
    }

    async fn describe_wire(&self, id: &str) -> Result<Option<DescribeWire>, SandboxError> {
        if id.is_empty() {
            return Ok(None);
        }
        let response = send(self.client.request(Method::GET, &["sandboxes", id])?).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let row: DescribeWire = json(accepted(response)?).await?;
        Ok(Some(row))
    }

    async fn list_sandbox_wires(&self, query: &Query) -> Result<Vec<DescribeWire>, SandboxError> {
        let metadata = metadata_query(query);
        let mut cursors = HashSet::new();
        let mut next = None::<String>;
        let mut result = Vec::new();
        loop {
            let mut request = self
                .client
                .request(Method::GET, &["v2", "sandboxes"])?
                .query(&[("limit", 100)]);
            if !metadata.is_empty() {
                request = request.query(&[("metadata", &metadata)]);
            }
            if let Some(cursor) = &next {
                request = request.query(&[("nextToken", cursor)]);
            }
            let response = accepted(send(request).await?)?;
            next = response
                .headers()
                .get("x-next-token")
                .map(|cursor| {
                    cursor
                        .to_str()
                        .map(str::to_owned)
                        .map_err(|_| HttpError::InvalidResponse)
                })
                .transpose()?
                .filter(|cursor| !cursor.is_empty());
            let rows: Vec<DescribeWire> = json(response).await?;
            result.extend(rows);
            let Some(cursor) = &next else {
                return Ok(result);
            };
            if !cursors.insert(cursor.clone()) {
                return Err(SandboxError::RepeatedPage);
            }
        }
    }

    async fn list_volumes_wire(&self) -> Result<Vec<VolumeWire>, SandboxError> {
        let response = accepted(send(self.client.request(Method::GET, &["volumes"])?).await?)?;
        let volumes: Vec<VolumeWire> = json(response).await?;
        Ok(volumes)
    }

    async fn find_volume_wire(&self, name: &str) -> Result<Option<VolumeWire>, SandboxError> {
        if name.trim().is_empty() {
            return Err(SandboxError::InvalidConfiguration);
        }
        let volumes = self.list_volumes_wire().await?;
        Ok(volumes.into_iter().find(|v| v.name == name))
    }

    async fn list_snapshots_wire(
        &self,
        name: Option<&str>,
    ) -> Result<Vec<SnapshotWire>, SandboxError> {
        let mut cursors = HashSet::new();
        let mut next = None::<String>;
        let mut out = Vec::new();
        loop {
            let mut request = self
                .client
                .request(Method::GET, &["snapshots"])?
                .query(&[("limit", "100")]);
            if let Some(filter_name) = name {
                request = request.query(&[("name", filter_name)]);
            }
            if let Some(cursor) = &next {
                request = request.query(&[("nextToken", cursor)]);
            }
            let response = accepted(send(request).await?)?;
            next = response
                .headers()
                .get("x-next-token")
                .map(|cursor| {
                    cursor
                        .to_str()
                        .map(str::to_owned)
                        .map_err(|_| HttpError::InvalidResponse)
                })
                .transpose()?
                .filter(|cursor| !cursor.is_empty());
            let rows: Vec<SnapshotWire> = json(response).await?;
            out.extend(rows);
            let Some(cursor) = &next else {
                return Ok(out);
            };
            if !cursors.insert(cursor.clone()) {
                return Err(SandboxError::RepeatedPage);
            }
        }
    }

    fn build_sandbox(self: &Arc<Self>, id: String, guest_state: GuestState) -> Arc<E2bSandbox> {
        let guest = Arc::new(GuestClient::new(id.clone(), self.timeout, guest_state));
        Arc::new(E2bSandbox {
            inner: Arc::clone(self),
            id,
            status: Mutex::new(Status::Running),
            guest,
        })
    }
}

impl E2b {
    pub fn new(key: &str, config: E2bConfig) -> Result<Self, SandboxError> {
        if key.is_empty() {
            return Err(SandboxError::MissingCredential);
        }
        let base = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&base)
            || config.default_template.is_empty()
            || config.lifetime_seconds == 0
            || config.sandbox_domain.trim().is_empty()
            || config.default_preview_port == 0
        {
            return Err(SandboxError::InvalidConfiguration);
        }
        if let Some(ref guest_url) = config.guest_url {
            let parsed = Url::parse(guest_url).map_err(|_| HttpError::InvalidConfiguration)?;
            if !secure_endpoint(&parsed) {
                return Err(SandboxError::InvalidConfiguration);
            }
        }
        Ok(Self {
            inner: Arc::new(E2bInner {
                client: ServiceClient::new(
                    base.as_str(),
                    Some((HeaderName::from_static("x-api-key"), key.to_owned())),
                    config.timeout,
                )?,
                default_template: config.default_template,
                timeout: config.timeout,
                lifetime_seconds: config.lifetime_seconds,
                sandbox_domain: config.sandbox_domain,
                guest_url: config.guest_url,
                default_preview_port: config.default_preview_port,
                default_allow_out: config.default_allow_out,
                guest_cache: Mutex::new(HashMap::new()),
            }),
        })
    }

    pub fn from_env() -> Result<Self, SandboxError> {
        let config = E2bConfig::default();
        Self::new(
            &std::env::var("E2B_API_KEY").unwrap_or_default(),
            E2bConfig {
                default_template: std::env::var("E2B_TEMPLATE_ID")
                    .ok()
                    .filter(|value| !value.is_empty())
                    .unwrap_or(config.default_template),
                ..config
            },
        )
    }

    /// Create a sandbox with public traffic and outbound internet access
    /// disabled by default. An idempotency key lets the caller retry safely.
    pub async fn create(
        &self,
        options: &CreateSandbox,
        idempotency_key: &str,
    ) -> Result<CreatedSandbox, SandboxError> {
        let (created, _) = self.inner.create_wire(options, idempotency_key).await?;
        Ok(created)
    }

    pub async fn destroy(&self, id: &str) -> Result<(), SandboxError> {
        self.inner.destroy_id(id).await
    }

    /// Suspend a sandbox (filesystem + memory snapshot). Returns `Ok(false)` when
    /// E2B responds `409 Conflict` (already paused), matching the TS contract.
    pub async fn pause(&self, id: &str) -> Result<bool, SandboxError> {
        self.inner.pause_id(id).await
    }

    /// Connect to (and resume if paused) a sandbox. Pass `timeout_seconds = None`
    /// for sweeps that must not rewrite the sandbox deadline.
    pub async fn connect(
        &self,
        id: &str,
        timeout_seconds: Option<u32>,
    ) -> Result<CreatedSandbox, SandboxError> {
        let (created, _) = self.inner.connect_wire(id, timeout_seconds).await?;
        Ok(created)
    }

    /// Extend a running sandbox's timeout deadline in seconds.
    pub async fn set_timeout(&self, id: &str, timeout_seconds: u32) -> Result<(), SandboxError> {
        self.inner.set_timeout_id(id, timeout_seconds).await
    }

    /// Apply a per-sandbox network egress policy (`open = true` allows public internet while
    /// denying `NON_PUBLIC_IPV4_CIDRS`; otherwise `allow_out` is enforced deny-by-default).
    pub async fn update_network(
        &self,
        id: &str,
        allow_out: &[String],
        open: bool,
    ) -> Result<(), SandboxError> {
        self.inner.update_network_id(id, allow_out, open).await
    }

    /// Compute the HTTPS preview URL for a sandbox port (`https://<port>-<id>.<domain>`).
    pub fn preview_url(&self, id: &str, port: Option<u16>, domain: Option<&str>) -> String {
        let port = port.unwrap_or(self.inner.default_preview_port);
        let domain = domain.unwrap_or(&self.inner.sandbox_domain);
        format!("https://{port}-{id}.{domain}")
    }

    /// Connect to an existing sandbox and return the concrete [`E2bSandbox`] handle.
    pub async fn get_sandbox(&self, id: &str) -> Result<Option<Arc<E2bSandbox>>, SandboxError> {
        match self
            .inner
            .connect_wire(id, Some(self.inner.lifetime_seconds))
            .await
        {
            Ok((created, guest)) => Ok(Some(self.inner.build_sandbox(created.id, guest))),
            Err(SandboxError::NotFound) => Ok(None),
            Err(err) => Err(err),
        }
    }

    async fn create_sandbox_handle(
        &self,
        config: SandboxConfig,
        discard_at_timeout: bool,
    ) -> Result<Arc<E2bSandbox>, SandboxError> {
        let mut env = BTreeMap::new();
        if let Some(vars) = config.env {
            for (k, v) in vars {
                env.insert(k, SecretValue::new(v));
            }
        }
        if let Some(vars) = config.self_delivered_env {
            for (k, v) in vars {
                env.insert(k, SecretValue::new(v));
            }
        }
        let options = CreateSandbox {
            project_id: config.project_id,
            template_id: config.template_id,
            env,
            labels: config.labels.unwrap_or_default(),
            volume_name: config.volume_name,
            volume_mount_path: config.volume_mount_path,
            discard_at_timeout,
        };
        let idempotency_key = format!("e2b-{}", next_nonce());
        let (created, guest_state) = self.inner.create_wire(&options, &idempotency_key).await?;
        let sandbox = self.inner.build_sandbox(created.id.clone(), guest_state);
        if !self.inner.default_allow_out.is_empty()
            && let Err(err) = sandbox.apply_network(&self.inner.default_allow_out).await
        {
            let _ = self.inner.destroy_id(&created.id).await;
            return Err(err);
        }
        Ok(sandbox)
    }
}

/// Live E2B Firecracker sandbox handle implementing [`Sandbox`].
pub struct E2bSandbox {
    inner: Arc<E2bInner>,
    id: String,
    status: Mutex<Status>,
    guest: Arc<GuestClient>,
}

impl E2bSandbox {
    fn set_status(&self, status: Status) {
        if let Ok(mut guard) = self.status.lock() {
            *guard = status;
        }
    }

    /// Apply the public-internet egress policy (all public destinations permitted,
    /// [`NON_PUBLIC_IPV4_CIDRS`] denied).
    pub async fn apply_network_open(&self) -> Result<(), SandboxError> {
        self.inner.update_network_id(&self.id, &[], true).await
    }

    /// Spawn a long-running interactive command or PTY session and return the
    /// concrete [`E2bSpawnHandle`] exposing `pid()` and `wait()`.
    pub async fn spawn_process(
        &self,
        command: &str,
        opts: Option<SpawnOptions>,
    ) -> Result<Arc<E2bSpawnHandle>, SandboxError> {
        self.guest.spawn(command, opts).await
    }
}

#[async_trait]
impl Sandbox for E2bSandbox {
    fn id(&self) -> &str {
        &self.id
    }

    fn status(&self) -> Status {
        self.status
            .lock()
            .map(|guard| *guard)
            .unwrap_or(Status::Running)
    }

    fn preview_url(&self) -> Option<String> {
        self.get_preview_url(None)
    }

    async fn start(&self) -> Result<(), SandboxError> {
        self.wake().await
    }

    async fn stop(&self) -> Result<(), SandboxError> {
        self.sleep().await
    }

    async fn sleep(&self) -> Result<(), SandboxError> {
        let _ = self.hibernate().await?;
        Ok(())
    }

    async fn wake(&self) -> Result<(), SandboxError> {
        self.resume().await
    }

    async fn exec(
        &self,
        command: &str,
        opts: Option<ExecOptions>,
    ) -> Result<ExecResult, SandboxError> {
        self.guest.exec(command, opts).await
    }

    async fn read_file(&self, path: &str) -> Result<String, SandboxError> {
        let bytes = self.read_file_bytes(path).await?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    async fn write_file(&self, path: &str, content: &str) -> Result<(), SandboxError> {
        self.write_file_bytes(path, content.as_bytes()).await
    }

    async fn read_dir(&self, path: &str) -> Result<Vec<DirEntry>, SandboxError> {
        self.guest.read_dir(path).await
    }

    async fn delete_file(&self, path: &str) -> Result<(), SandboxError> {
        self.guest.delete_file(path).await
    }

    fn get_preview_url(&self, port: Option<u16>) -> Option<String> {
        let port = port.unwrap_or(self.inner.default_preview_port);
        if port == 0 {
            return None;
        }
        let domain = self.guest.snapshot_state().domain;
        Some(format!("https://{port}-{}.{domain}", self.id))
    }

    fn on_file_change(&self, _callback: FileChangeCallback) {}

    fn supports(&self, capability: SandboxCapability) -> bool {
        matches!(
            capability,
            SandboxCapability::Spawn
                | SandboxCapability::ReadFileBytes
                | SandboxCapability::WriteFileBytes
                | SandboxCapability::Hibernate
                | SandboxCapability::Resume
                | SandboxCapability::ExportFiles
                | SandboxCapability::ExportArchive
                | SandboxCapability::ImportFiles
                | SandboxCapability::ApplyNetwork
                | SandboxCapability::KeepAlive
        )
    }

    async fn spawn(
        &self,
        command: &str,
        opts: Option<SpawnOptions>,
    ) -> Result<Arc<dyn SpawnHandle>, SandboxError> {
        Ok(self.spawn_process(command, opts).await?)
    }

    async fn read_file_bytes(&self, path: &str) -> Result<Vec<u8>, SandboxError> {
        self.guest.read_file_bytes(path).await
    }

    async fn write_file_bytes(&self, path: &str, content: &[u8]) -> Result<(), SandboxError> {
        self.guest.write_file_bytes(path, content).await
    }

    async fn hibernate(&self) -> Result<HibernationOutcome, SandboxError> {
        let newly_paused = self.inner.pause_id(&self.id).await?;
        self.set_status(Status::Sleeping);
        Ok(HibernationOutcome {
            processes_preserved: true,
            mechanism: "pause".to_owned(),
            detail: (!newly_paused).then(|| "the sandbox was already paused".to_owned()),
        })
    }

    async fn resume(&self) -> Result<(), SandboxError> {
        let (_, guest_state) = self
            .inner
            .connect_wire(&self.id, Some(self.inner.lifetime_seconds))
            .await?;
        self.guest.update(guest_state);
        self.set_status(Status::Running);
        Ok(())
    }

    async fn export_files(
        &self,
        opts: &SandboxArchiveExportOptions,
    ) -> Result<Vec<u8>, SandboxError> {
        self.guest.export_files(opts).await
    }

    async fn export_archive(
        &self,
        opts: &SandboxArchiveExportOptions,
    ) -> Result<Arc<dyn SandboxArchiveDownload>, SandboxError> {
        self.guest.export_archive(opts).await
    }

    async fn import_files(
        &self,
        archive: &[u8],
        opts: &SandboxDirectTransferOptions,
    ) -> Result<(), SandboxError> {
        self.guest.import_files(archive, opts).await
    }

    async fn apply_network(&self, allow_out: &[String]) -> Result<(), SandboxError> {
        self.inner
            .update_network_id(&self.id, allow_out, false)
            .await
    }

    async fn keep_alive(&self, timeout: Duration) -> Result<(), SandboxError> {
        let seconds = u32::try_from(timeout.as_secs())
            .ok()
            .filter(|&secs| secs > 0)
            .ok_or(SandboxError::InvalidConfiguration)?;
        self.inner.set_timeout_id(&self.id, seconds).await
    }
}

/// Passive read-only E2B handle that serves direct file reads without calling `/connect`.
pub struct E2bReadOnlySandbox {
    inner: Arc<E2bInner>,
    id: String,
    guest: Arc<GuestClient>,
}

impl E2bReadOnlySandbox {
    async fn ensure_running(&self) -> Result<(), SandboxError> {
        let Some(row) = self.inner.describe_wire(&self.id).await? else {
            return Err(SandboxError::NotFound);
        };
        if row.state.as_deref() == Some("paused") {
            return Err(SandboxError::Unsupported);
        }
        Ok(())
    }
}

#[async_trait]
impl Sandbox for E2bReadOnlySandbox {
    fn id(&self) -> &str {
        &self.id
    }

    fn status(&self) -> Status {
        Status::Running
    }

    async fn start(&self) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn stop(&self) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn sleep(&self) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn wake(&self) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn exec(
        &self,
        _command: &str,
        _opts: Option<ExecOptions>,
    ) -> Result<ExecResult, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn read_file(&self, path: &str) -> Result<String, SandboxError> {
        let bytes = self.read_file_bytes(path).await?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    async fn read_file_bytes(&self, path: &str) -> Result<Vec<u8>, SandboxError> {
        self.ensure_running().await?;
        self.guest.read_file_bytes(path).await
    }

    async fn write_file(&self, _path: &str, _content: &str) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn read_dir(&self, _path: &str) -> Result<Vec<DirEntry>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn delete_file(&self, _path: &str) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    fn get_preview_url(&self, port: Option<u16>) -> Option<String> {
        let port = port.unwrap_or(self.inner.default_preview_port);
        if port == 0 {
            return None;
        }
        let domain = self.guest.snapshot_state().domain;
        Some(format!("https://{port}-{}.{domain}", self.id))
    }

    fn on_file_change(&self, _callback: FileChangeCallback) {}

    fn supports(&self, capability: SandboxCapability) -> bool {
        matches!(capability, SandboxCapability::ReadFileBytes)
    }
}

#[async_trait]
impl SandboxProvider for E2b {
    fn name(&self) -> &str {
        "e2b"
    }

    fn hosting_capabilities(&self) -> Option<ProductionHostingCapabilities> {
        Some(HOSTING_CAPABILITIES)
    }

    fn default_idle_action(&self) -> Option<SandboxIdleAction> {
        Some(SandboxIdleAction::Suspend)
    }

    fn supports(&self, capability: ProviderCapability) -> bool {
        matches!(
            capability,
            ProviderCapability::ReadOnly
                | ProviderCapability::CreateVolume
                | ProviderCapability::RemoveVolume
                | ProviderCapability::VolumeExists
                | ProviderCapability::ListVolumes
                | ProviderCapability::CommitTemplate
                | ProviderCapability::GetTemplate
                | ProviderCapability::ListTemplates
                | ProviderCapability::RemoveTemplate
                | ProviderCapability::Describe
                | ProviderCapability::Find
                | ProviderCapability::VerifyEgress
        )
    }

    async fn create(&self, config: SandboxConfig) -> Result<Arc<dyn Sandbox>, SandboxError> {
        Ok(self.create_sandbox_handle(config, false).await?)
    }

    async fn get(&self, id: &str) -> Result<Option<Arc<dyn Sandbox>>, SandboxError> {
        match self
            .inner
            .connect_wire(id, Some(self.inner.lifetime_seconds))
            .await
        {
            Ok((created, guest)) => Ok(Some(self.inner.build_sandbox(created.id, guest))),
            Err(SandboxError::NotFound) => Ok(None),
            Err(err) => Err(err),
        }
    }

    async fn read_only(&self, id: &str) -> Result<Option<Arc<dyn Sandbox>>, SandboxError> {
        let Some(row) = self.inner.describe_wire(id).await? else {
            return Ok(None);
        };
        if row.state.as_deref() == Some("paused") {
            return Ok(None);
        }
        let Some(guest_state) = self.inner.cached_guest(id) else {
            return Ok(None);
        };
        let guest = Arc::new(GuestClient::new(
            id.to_owned(),
            self.inner.timeout,
            guest_state,
        ));
        Ok(Some(Arc::new(E2bReadOnlySandbox {
            inner: Arc::clone(&self.inner),
            id: id.to_owned(),
            guest,
        })))
    }

    async fn list(&self, _user_id: &str) -> Result<Vec<Arc<dyn Sandbox>>, SandboxError> {
        let rows = self.inner.list_sandbox_wires(&Query::default()).await?;
        let mut handles: Vec<Arc<dyn Sandbox>> = Vec::new();
        for row in rows {
            // Never connect to paused sandboxes during enumeration: connecting resumes them.
            if row.state.as_deref() == Some("paused") {
                continue;
            }
            match self.inner.connect_wire(&row.sandbox_id, None).await {
                Ok((created, guest)) => handles.push(self.inner.build_sandbox(created.id, guest)),
                Err(SandboxError::NotFound) => continue,
                Err(err) => return Err(err),
            }
        }
        Ok(handles)
    }

    async fn destroy(&self, id: &str) -> Result<(), SandboxError> {
        self.inner.destroy_id(id).await
    }

    async fn create_volume(&self, name: &str) -> Result<(), SandboxError> {
        if self.inner.find_volume_wire(name).await?.is_some() {
            return Ok(());
        }
        let create_result = send(
            self.inner
                .client
                .request(Method::POST, &["volumes"])?
                .json(&CreateVolumeWire { name }),
        )
        .await;
        match create_result.and_then(accepted) {
            Ok(_) => Ok(()),
            Err(err) => {
                if self
                    .inner
                    .find_volume_wire(name)
                    .await
                    .ok()
                    .flatten()
                    .is_some()
                {
                    return Ok(());
                }
                Err(err.into())
            }
        }
    }

    async fn remove_volume(&self, name: &str) -> Result<(), SandboxError> {
        let Some(vol) = self.inner.find_volume_wire(name).await? else {
            return Ok(());
        };
        let response = send(
            self.inner
                .client
                .request(Method::DELETE, &["volumes", &vol.volume_id])?,
        )
        .await?;
        if response.status() != StatusCode::NOT_FOUND {
            accepted(response)?;
        }
        Ok(())
    }

    async fn volume_exists(&self, name: &str) -> Result<bool, SandboxError> {
        Ok(self.inner.find_volume_wire(name).await?.is_some())
    }

    async fn list_volumes(
        &self,
        opts: Option<ListVolumesOptions>,
    ) -> Result<Vec<VolumeInfo>, SandboxError> {
        let volumes = self.inner.list_volumes_wire().await?;
        let sandboxes = self.inner.list_sandbox_wires(&Query::default()).await?;
        let mut attached = HashSet::new();
        for sbx in sandboxes {
            for mount in sbx.volume_mounts.unwrap_or_default() {
                attached.insert(mount.name);
            }
        }
        let mut out = Vec::new();
        for volume in volumes {
            if let Some(prefix) = opts.as_ref().and_then(|o| o.name_prefix.as_deref())
                && !volume.name.starts_with(prefix)
            {
                continue;
            }
            let is_attached = attached.contains(&volume.name);
            if let Some(want) = opts.as_ref().and_then(|o| o.attached)
                && is_attached != want
            {
                continue;
            }
            out.push(VolumeInfo {
                name: volume.name,
                attached: is_attached,
                created_at: None,
                size_bytes: None,
            });
        }
        Ok(out)
    }

    async fn commit_template(
        &self,
        opts: CommitTemplateOptions,
    ) -> Result<SandboxTemplate, SandboxError> {
        if opts.sandbox_id.is_empty() || opts.template_id.is_empty() {
            return Err(SandboxError::InvalidConfiguration);
        }
        if let Some(ref capture_paths) = opts.capture_paths
            && !capture_paths.is_empty()
            && let Some(info) = self.inner.describe_wire(&opts.sandbox_id).await?
        {
            for mount in info.volume_mounts.unwrap_or_default() {
                if let Some(ref mount_path) = mount.path {
                    let normalized = mount_path.trim_end_matches('/');
                    for path in capture_paths {
                        let p = path.trim_end_matches('/');
                        if p == normalized || p.starts_with(&format!("{normalized}/")) {
                            return Err(SandboxError::Unsupported);
                        }
                    }
                }
            }
        }
        let request = self
            .inner
            .client
            .request(Method::POST, &["sandboxes", &opts.sandbox_id, "snapshots"])?
            .json(&CreateSnapshotWire {
                name: &opts.template_id,
                memory: true,
            });
        let snapshot: SnapshotWire = json(accepted(send(request).await?)?).await?;
        if snapshot.snapshot_id.is_empty() {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(SandboxTemplate {
            id: opts.template_id,
            template_ref: snapshot.snapshot_id,
            created_at: Utc::now(),
            size_bytes: None,
            label: opts.label,
            in_use: true,
        })
    }

    async fn get_template(&self, id: &str) -> Result<Option<SandboxTemplate>, SandboxError> {
        if id.trim().is_empty() {
            return Err(SandboxError::InvalidConfiguration);
        }
        let found = self.inner.list_snapshots_wire(Some(id)).await?;
        let Some(snapshot) = found
            .into_iter()
            .find(|snap| bare_snapshot_name(snap) == id)
        else {
            return Ok(None);
        };
        let sandboxes = self.inner.list_sandbox_wires(&Query::default()).await?;
        let in_use = sandboxes.iter().any(|sbx| {
            sbx.alias.as_deref().map(bare_name_from_ref) == Some(id)
                || sbx.template_id.as_deref().map(bare_name_from_ref) == Some(id)
        });
        Ok(Some(SandboxTemplate {
            id: id.to_owned(),
            template_ref: snapshot.snapshot_id,
            created_at: Utc::now(),
            size_bytes: None,
            label: None,
            in_use,
        }))
    }

    async fn list_templates(
        &self,
        opts: Option<ListTemplatesOptions>,
    ) -> Result<Vec<SandboxTemplate>, SandboxError> {
        let snapshots = self.inner.list_snapshots_wire(None).await?;
        let sandboxes = self.inner.list_sandbox_wires(&Query::default()).await?;
        let mut in_use_names = HashSet::new();
        for sbx in sandboxes {
            if let Some(ref alias) = sbx.alias {
                in_use_names.insert(bare_name_from_ref(alias).to_owned());
            }
            if let Some(ref tpl) = sbx.template_id {
                in_use_names.insert(bare_name_from_ref(tpl).to_owned());
            }
        }
        let prefix = opts.as_ref().and_then(|o| o.id_prefix.as_deref());
        let mut out = Vec::new();
        for snapshot in snapshots {
            let id = bare_snapshot_name(&snapshot);
            if let Some(p) = prefix
                && !id.starts_with(p)
            {
                continue;
            }
            let in_use = in_use_names.contains(&id);
            out.push(SandboxTemplate {
                id,
                template_ref: snapshot.snapshot_id,
                created_at: Utc::now(),
                size_bytes: None,
                label: None,
                in_use,
            });
        }
        Ok(out)
    }

    async fn remove_template(&self, id: &str) -> Result<(), SandboxError> {
        let Some(template) = self.get_template(id).await? else {
            return Ok(());
        };
        if template.in_use {
            return Err(SandboxError::ExecutionFailed(format!(
                "Refusing to delete template '{id}': a sandbox is currently running from it"
            )));
        }
        let response = send(
            self.inner
                .client
                .request(Method::DELETE, &["templates", &template.template_ref])?,
        )
        .await?;
        if response.status() != StatusCode::NOT_FOUND {
            accepted(response)?;
        }
        Ok(())
    }

    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError> {
        <Self as SandboxInventory>::describe(self, id).await
    }

    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        <Self as SandboxInventory>::find(self, query).await
    }

    async fn verify_egress(&self) -> Result<EgressVerdict, SandboxError> {
        let handle = match self
            .create_sandbox_handle(
                SandboxConfig {
                    project_id: format!("egress-probe-{}", next_nonce()),
                    ..SandboxConfig::default()
                },
                true,
            )
            .await
        {
            Ok(sbx) => sbx,
            Err(err) => {
                return Ok(EgressVerdict {
                    state: EgressFilterState::Inconclusive,
                    detail: format!("Could not create a probe sandbox: {err}"),
                    remediation: Some("Check E2B_API_KEY and account capacity.".to_owned()),
                });
            }
        };

        let policy_err = handle
            .apply_network(&[EGRESS_PROBE_ALLOW.to_owned(), "*.npmjs.org".to_owned()])
            .await
            .err();

        let probe_one =
            |host: &str| format!("curl -s -o /dev/null -m 8 -w '%{{http_code}}' https://{host}/");
        let verdict = match (
            handle.exec(&probe_one(EGRESS_PROBE_ALLOW), None).await,
            handle.exec(&probe_one(EGRESS_PROBE_DENY), None).await,
            handle.exec(&probe_one(EGRESS_PROBE_RAW_IP), None).await,
        ) {
            (Ok(allowed), Ok(denied_host), Ok(denied_ip)) => {
                let mut v = classify_egress_probe(&EgressProbeCodes {
                    allowed: allowed.stdout.trim().to_owned(),
                    denied_host: denied_host.stdout.trim().to_owned(),
                    denied_ip: denied_ip.stdout.trim().to_owned(),
                });
                if let Some(err) = policy_err
                    && v.state != EgressFilterState::Open
                {
                    v = EgressVerdict {
                        state: EgressFilterState::Inconclusive,
                        detail: format!(
                            "Egress probe ran, but deny-by-default policy could not be applied: {err}"
                        ),
                        remediation: Some(
                            "Check the E2B account supports network policy, then re-probe."
                                .to_owned(),
                        ),
                    };
                }
                v
            }
            (Err(err), _, _) | (_, Err(err), _) | (_, _, Err(err)) => EgressVerdict {
                state: EgressFilterState::Inconclusive,
                detail: format!("Egress probe could not run: {err}"),
                remediation: None,
            },
        };

        if self.inner.destroy_id(handle.id()).await.is_err() {
            let _ = self.inner.destroy_id(handle.id()).await;
        }
        Ok(verdict)
    }
}

fn bare_name_from_ref(reference: &str) -> &str {
    let without_tag = reference
        .rsplit_once(':')
        .map_or(reference, |(left, _)| left);
    without_tag
        .rsplit_once('/')
        .map_or(without_tag, |(_, right)| right)
}

fn bare_snapshot_name(snapshot: &SnapshotWire) -> String {
    let full = snapshot
        .names
        .as_ref()
        .and_then(|names| names.first())
        .map(String::as_str)
        .unwrap_or(&snapshot.snapshot_id);
    bare_name_from_ref(full).to_owned()
}

#[derive(Serialize)]
struct ConnectWire {
    timeout: u32,
}

#[derive(Serialize)]
struct CreateVolumeWire<'a> {
    name: &'a str,
}

#[derive(Deserialize)]
struct VolumeWire {
    #[serde(rename = "volumeID")]
    volume_id: String,
    name: String,
}

#[derive(Serialize)]
struct CreateSnapshotWire<'a> {
    name: &'a str,
    memory: bool,
}

#[derive(Deserialize)]
struct SnapshotWire {
    #[serde(rename = "snapshotID")]
    snapshot_id: String,
    names: Option<Vec<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateWire<'a> {
    #[serde(rename = "templateID")]
    template: &'a str,
    metadata: BTreeMap<String, String>,
    env_vars: BTreeMap<&'a str, &'a str>,
    timeout: u32,
    #[serde(rename = "allow_internet_access")]
    allow_internet_access: bool,
    network: Network,
    auto_pause: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    auto_pause_memory: Option<bool>,
    auto_resume: AutoResume,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    volume_mounts: Vec<VolumeMount<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Network {
    allow_public_traffic: bool,
}

#[derive(Serialize)]
struct AutoResume {
    enabled: bool,
}

#[derive(Serialize)]
struct VolumeMount<'a> {
    name: &'a str,
    path: &'a str,
}

#[derive(Deserialize)]
struct DescribeVolume {
    name: String,
    path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DescribeWire {
    #[serde(rename = "sandboxID")]
    sandbox_id: String,
    #[serde(rename = "templateID")]
    template_id: Option<String>,
    alias: Option<String>,
    metadata: Option<BTreeMap<String, String>>,
    started_at: Option<DateTime<Utc>>,
    state: Option<String>,
    volume_mounts: Option<Vec<DescribeVolume>>,
}

impl From<DescribeWire> for Descriptor {
    fn from(row: DescribeWire) -> Self {
        let labels = row.metadata.unwrap_or_default();
        Self {
            id: row.sandbox_id,
            project_id: labels.get("projectId").cloned(),
            status: match row.state.as_deref() {
                Some("paused") => Status::Sleeping,
                _ => Status::Running,
            },
            labels,
            created_at: row.started_at,
            started_at: row.started_at,
            template_ref: row.template_id,
            volume_name: row
                .volume_mounts
                .and_then(|mounts| mounts.into_iter().next())
                .map(|mount| mount.name),
            ports: Vec::new(),
        }
    }
}

fn metadata_query(query: &Query) -> String {
    let labels = query
        .labels
        .iter()
        .filter(|(key, _)| query.project_id.is_none() || key.as_str() != "projectId")
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .chain(
            query
                .project_id
                .as_deref()
                .map(|project_id| ("projectId", project_id)),
        );
    url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(labels)
        .finish()
}

#[async_trait]
impl SandboxInventory for E2b {
    fn name(&self) -> &'static str {
        "e2b"
    }

    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError> {
        Ok(self.inner.describe_wire(id).await?.map(Descriptor::from))
    }

    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        let rows = self.inner.list_sandbox_wires(query).await?;
        Ok(rows
            .into_iter()
            .map(Descriptor::from)
            .filter(|row| query.matches(row))
            .collect())
    }
}
