//! E2B control-plane lifecycle and passive inventory.

use std::{
    collections::{BTreeMap, HashSet},
    time::Duration,
};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::{HeaderName, Method, StatusCode};
use molecule_api::{
    code_sandbox::{
        Descriptor, EgressFilterState, EgressVerdict, ProductionHostingCapabilities, Query,
        SandboxError, SandboxInventory, Status,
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

pub struct E2bConfig {
    pub base_url: String,
    pub default_template: String,
    pub timeout: Duration,
    pub lifetime_seconds: u32,
}

impl Default for E2bConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.e2b.app".to_owned(),
            default_template: "base".to_owned(),
            timeout: Duration::from_secs(30),
            lifetime_seconds: 3600,
        }
    }
}

pub struct E2b {
    client: ServiceClient,
    default_template: String,
    lifetime_seconds: u32,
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

impl E2b {
    pub fn new(key: &str, config: E2bConfig) -> Result<Self, SandboxError> {
        if key.is_empty() {
            return Err(SandboxError::MissingCredential);
        }
        let base = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&base)
            || config.default_template.is_empty()
            || config.lifetime_seconds == 0
        {
            return Err(SandboxError::InvalidConfiguration);
        }
        Ok(Self {
            client: ServiceClient::new(
                base.as_str(),
                Some((HeaderName::from_static("x-api-key"), key.to_owned())),
                config.timeout,
            )?,
            default_template: config.default_template,
            lifetime_seconds: config.lifetime_seconds,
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
        let sandbox: CreatedSandbox = json(accepted(send(request).await?)?).await?;
        if sandbox.id.is_empty() {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(sandbox)
    }

    pub async fn destroy(&self, id: &str) -> Result<(), SandboxError> {
        let response = send(self.client.request(Method::DELETE, &["sandboxes", id])?).await?;
        if response.status() != StatusCode::NOT_FOUND {
            accepted(response)?;
        }
        Ok(())
    }

    /// Suspend a sandbox (filesystem + memory snapshot). Returns `Ok(false)` when
    /// E2B responds `409 Conflict` (already paused), matching the TS contract.
    pub async fn pause(&self, id: &str) -> Result<bool, SandboxError> {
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

    /// Connect to (and resume if paused) a sandbox. Pass `timeout_seconds = None`
    /// for sweeps that must not rewrite the sandbox deadline.
    pub async fn connect(
        &self,
        id: &str,
        timeout_seconds: Option<u32>,
    ) -> Result<CreatedSandbox, SandboxError> {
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
        let sandbox: CreatedSandbox = json(accepted(response)?).await?;
        if sandbox.id.is_empty() {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(sandbox)
    }

    /// Extend a running sandbox's timeout deadline in seconds.
    pub async fn set_timeout(&self, id: &str, timeout_seconds: u32) -> Result<(), SandboxError> {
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

    /// Apply a per-sandbox network egress policy (`open = true` allows public internet while
    /// denying `NON_PUBLIC_IPV4_CIDRS`; otherwise `allow_out` is enforced deny-by-default).
    pub async fn update_network(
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

    /// Compute the HTTPS preview URL for a sandbox port (`https://<port>-<id>.<domain>`).
    pub fn preview_url(&self, id: &str, port: Option<u16>, domain: Option<&str>) -> String {
        let port = port.unwrap_or(DEFAULT_PREVIEW_PORT);
        let domain = domain.unwrap_or(DEFAULT_PREVIEW_DOMAIN);
        format!("https://{port}-{id}.{domain}")
    }
}

#[derive(Serialize)]
struct ConnectWire {
    timeout: u32,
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
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DescribeWire {
    #[serde(rename = "sandboxID")]
    sandbox_id: String,
    #[serde(rename = "templateID")]
    template_id: Option<String>,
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
        if id.is_empty() {
            return Ok(None);
        }
        let response = send(self.client.request(Method::GET, &["sandboxes", id])?).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let row: DescribeWire = json(accepted(response)?).await?;
        Ok(Some(row.into()))
    }

    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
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
            result.extend(
                rows.into_iter()
                    .map(Descriptor::from)
                    .filter(|row| query.matches(row)),
            );
            let Some(cursor) = &next else {
                return Ok(result);
            };
            if !cursors.insert(cursor.clone()) {
                return Err(SandboxError::RepeatedPage);
            }
        }
    }
}
