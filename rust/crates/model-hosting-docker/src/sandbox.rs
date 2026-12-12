//! Full Docker code-sandbox provider (`@molecule/api-code-sandbox-docker`).
//!
//! Implements [`SandboxProvider`], [`SandboxInventory`], and [`Sandbox`] against
//! the Docker Engine HTTP API over a Unix domain socket or TCP/HTTPS endpoint,
//! including interactive `spawn` via HTTP/1.1 `Upgrade: tcp`, CRIU checkpoint
//! hibernation with stop fallback, named volumes, committed/published templates,
//! archive export/import, host capacity measurement, and two-leg egress checks.

use std::{
    collections::{BTreeMap, HashSet},
    net::IpAddr,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use http::{Method, StatusCode};
use molecule_api::{
    code_sandbox::{
        ActivateOptions, CloseCallback, CommitTemplateOptions, Descriptor, DirEntry, DirEntryType,
        EgressFilterState, EgressVerdict, ExecOptions, ExecResult, FileChangeCallback,
        FileChangeEvent, FileChangeType, HibernationOutcome, ListTemplatesOptions,
        ListVolumesOptions, OutputCallback, Port, ProductionHostingCapabilities,
        ProviderCapability, PtySize, Query, RestartPolicy, Sandbox, SandboxArchiveExportOptions,
        SandboxCapability, SandboxCapacity, SandboxConfig, SandboxDirectTransferOptions,
        SandboxError, SandboxHeadroom, SandboxIdleAction, SandboxInventory, SandboxProvider,
        SandboxResources, SandboxResourcesPatch, SandboxTemplate, SpawnHandle, SpawnOptions,
        Status, VolumeInfo,
    },
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_http::{accepted, body_with_limit, json, send};
use reqwest::{Client, Response};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json as json_value};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpStream, UnixStream},
    sync::mpsc,
};
use url::Url;
use uuid::Uuid;

use crate::engine::split_image;

const DEFAULT_SOCKET_PATH: &str = "/var/run/docker.sock";
const DEFAULT_API_VERSION: &str = "v1.47";
const DEFAULT_IMAGE: &str = "node:22-slim";
const DEFAULT_NETWORK: &str = "molecule-sandboxes";
const DEFAULT_LABEL_PREFIX: &str = "molecule-sandbox";
const DEFAULT_PUBLISH_HOST_IP: &str = "127.0.0.1";
const DEFAULT_PREVIEW_PORT: u16 = 5173;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_EXEC_TIMEOUT_MS: u64 = 60_000;
const HIBERNATE_CHECKPOINT_ID: &str = "mol-hibernate";
const TEMPLATE_REPO_PREFIX: &str = "molecule-template-";
const MAX_ARCHIVE_BYTES: usize = 256 * 1024 * 1024;
const BASE64_CHUNK_RAW_BYTES: usize = 48 * 1024;

const EGRESS_CONTROL_HOST: &str = "registry.npmjs.org";
const EGRESS_DENIED_HOST: &str = "example.com";
const EGRESS_DENIED_IP: &str = "1.1.1.1";

/// Resolved Docker Engine connection target.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DockerEndpoint {
    Unix(PathBuf),
    Tcp(Url),
}

/// Optional OCI registry credentials sent via `X-Registry-Auth` on push/pull.
#[derive(Clone, Debug)]
pub struct RegistryAuth {
    pub username: String,
    pub password: SecretValue,
    pub server_address: String,
}

impl RegistryAuth {
    fn encode_header(&self) -> Result<String, SandboxError> {
        let payload = serde_json::to_vec(&json_value!({
            "username": self.username,
            "password": self.password.expose(),
            "serveraddress": self.server_address,
        }))
        .map_err(|_| SandboxError::InvalidConfiguration)?;
        Ok(base64_encode(&payload))
    }
}

/// Strategy used by [`Sandbox::hibernate`].
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum HibernationMode {
    /// Attempt CRIU checkpoint first and fall back to container stop if unavailable.
    #[default]
    Auto,
    /// Require CRIU checkpointing; return an error if the daemon rejects it.
    CheckpointOnly,
    /// Skip checkpointing and always stop the container.
    StopOnly,
}

/// Configuration for [`DockerSandboxProvider`].
#[derive(Clone, Debug)]
pub struct DockerSandboxConfig {
    pub socket_path: Option<PathBuf>,
    pub docker_host: Option<String>,
    pub api_version: String,
    pub default_image: String,
    pub network: String,
    pub label_prefix: String,
    pub default_resources: SandboxResources,
    pub default_publish_ports: Vec<u16>,
    pub publish_host_ip: String,
    pub allow_public_bind: bool,
    pub allow_plain_tcp: bool,
    pub is_production: bool,
    pub preview_url_template: Option<String>,
    pub template_registry: Option<String>,
    pub template_registry_auth: Option<RegistryAuth>,
    pub hibernation_mode: HibernationMode,
    pub egress_probe_image: Option<String>,
    pub min_free_disk_bytes: u64,
    pub min_free_inodes: u64,
    pub min_available_memory_bytes: u64,
    pub timeout: Duration,
}

impl Default for DockerSandboxConfig {
    fn default() -> Self {
        Self {
            socket_path: None,
            docker_host: None,
            api_version: DEFAULT_API_VERSION.to_owned(),
            default_image: DEFAULT_IMAGE.to_owned(),
            network: DEFAULT_NETWORK.to_owned(),
            label_prefix: DEFAULT_LABEL_PREFIX.to_owned(),
            default_resources: SandboxResources {
                cpu: 1.0,
                cpu_kind: None,
                memory_mb: 1024,
                disk_mb: 0,
                pids_limit: Some(256),
            },
            default_publish_ports: vec![DEFAULT_PREVIEW_PORT, 3000],
            publish_host_ip: DEFAULT_PUBLISH_HOST_IP.to_owned(),
            allow_public_bind: false,
            allow_plain_tcp: false,
            is_production: std::env::var("NODE_ENV")
                .is_ok_and(|value| value.eq_ignore_ascii_case("production")),
            preview_url_template: None,
            template_registry: None,
            template_registry_auth: None,
            hibernation_mode: HibernationMode::Auto,
            egress_probe_image: None,
            min_free_disk_bytes: 2 * 1024 * 1024 * 1024,
            min_free_inodes: 50_000,
            min_available_memory_bytes: 512 * 1024 * 1024,
            timeout: DEFAULT_TIMEOUT,
        }
    }
}

/// Parse a `DOCKER_HOST` string or socket path into a validated [`DockerEndpoint`].
///
/// Refuses unencrypted TCP (`tcp://` or `http://`) in production unless
/// `allow_plain_tcp` is explicitly enabled.
pub fn parse_docker_host(
    raw: &str,
    is_production: bool,
    allow_plain_tcp: bool,
) -> Result<DockerEndpoint, SandboxError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(SandboxError::InvalidConfiguration);
    }
    if let Some(rest) = trimmed.strip_prefix("unix://") {
        let path = PathBuf::from(rest);
        if !path.is_absolute() {
            return Err(SandboxError::InvalidConfiguration);
        }
        return Ok(DockerEndpoint::Unix(path));
    }
    if trimmed.starts_with('/') {
        return Ok(DockerEndpoint::Unix(PathBuf::from(trimmed)));
    }
    let normalized = if let Some(rest) = trimmed.strip_prefix("tcp://") {
        format!("http://{rest}")
    } else {
        trimmed.to_owned()
    };
    let url = Url::parse(&normalized).map_err(|_| SandboxError::InvalidConfiguration)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(SandboxError::InvalidConfiguration);
    }
    if url.scheme() == "http" && is_production && !allow_plain_tcp {
        return Err(SandboxError::InvalidConfiguration);
    }
    Ok(DockerEndpoint::Tcp(url))
}

/// Validate and normalize the host IP used for published sandbox ports.
///
/// Refuses wildcard binds (`0.0.0.0`, `::`, empty) in production unless
/// `allow_public_bind` is explicitly enabled.
pub fn resolve_publish_host_ip(
    raw: Option<&str>,
    is_production: bool,
    allow_public_bind: bool,
) -> Result<IpAddr, SandboxError> {
    let candidate = raw.unwrap_or(DEFAULT_PUBLISH_HOST_IP).trim();
    if candidate.is_empty() {
        return Err(SandboxError::InvalidConfiguration);
    }
    let ip: IpAddr = candidate
        .parse()
        .map_err(|_| SandboxError::InvalidConfiguration)?;
    if ip.is_unspecified() && is_production && !allow_public_bind {
        return Err(SandboxError::InvalidConfiguration);
    }
    Ok(ip)
}

/// Merge and validate container ports to publish, deduplicating while preserving order.
pub fn resolve_publish_ports(
    requested: Option<&[u16]>,
    defaults: &[u16],
) -> Result<Vec<u16>, SandboxError> {
    let source = requested.unwrap_or(defaults);
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(source.len());
    for &port in source {
        if port == 0 {
            return Err(SandboxError::InvalidConfiguration);
        }
        if seen.insert(port) {
            out.push(port);
        }
    }
    Ok(out)
}

/// Demultiplex Docker's 8-byte attached stream framing (`stdout = 1`, `stderr = 2`).
pub fn demux_docker_stream(raw: &[u8]) -> (String, String) {
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut offset = 0usize;
    let mut parsed_any = false;
    while offset + 8 <= raw.len() {
        let stream_type = raw[offset];
        let pad_zero = raw[offset + 1] == 0 && raw[offset + 2] == 0 && raw[offset + 3] == 0;
        let frame_len = u32::from_be_bytes([
            raw[offset + 4],
            raw[offset + 5],
            raw[offset + 6],
            raw[offset + 7],
        ]) as usize;
        if !matches!(stream_type, 0..=3) || !pad_zero || offset + 8 + frame_len > raw.len() {
            break;
        }
        parsed_any = true;
        let payload = &raw[offset + 8..offset + 8 + frame_len];
        match stream_type {
            2 => stderr.extend_from_slice(payload),
            _ => stdout.extend_from_slice(payload),
        }
        offset += 8 + frame_len;
    }
    if !parsed_any && !raw.is_empty() {
        return (String::from_utf8_lossy(raw).into_owned(), String::new());
    }
    (
        String::from_utf8_lossy(&stdout).into_owned(),
        String::from_utf8_lossy(&stderr).into_owned(),
    )
}

/// Classify the three egress probe curl status codes into an [`EgressVerdict`].
///
/// An incomplete or unreadable probe always yields [`EgressFilterState::Inconclusive`],
/// never [`EgressFilterState::Filtered`].
pub fn classify_egress_probe(allowed: &str, denied_host: &str, denied_ip: &str) -> EgressVerdict {
    fn answered(code: &str) -> bool {
        let b = code.trim().as_bytes();
        b.len() == 3
            && (b'1'..=b'5').contains(&b[0])
            && b[1].is_ascii_digit()
            && b[2].is_ascii_digit()
    }
    fn blocked(code: &str) -> bool {
        let trimmed = code.trim();
        trimmed.is_empty() || trimmed.bytes().all(|byte| byte == b'0')
    }

    if answered(denied_host) || answered(denied_ip) {
        return EgressVerdict {
            state: EgressFilterState::Open,
            detail: format!(
                "Non-allow-listed egress was reachable (host={}, rawIP={}, allowed={}).",
                denied_host.trim(),
                denied_ip.trim(),
                allowed.trim()
            ),
            remediation: Some(
                "Attach sandboxes to an internal Docker network or enforce outbound firewall/proxy rules."
                    .to_owned(),
            ),
        };
    }
    if !answered(allowed) {
        return EgressVerdict {
            state: EgressFilterState::Inconclusive,
            detail: format!(
                "Probe container could not reach control host (allowed={}, host={}, rawIP={}).",
                allowed.trim(),
                denied_host.trim(),
                denied_ip.trim()
            ),
            remediation: Some(
                "Check Docker network connectivity and that the probe image has curl installed."
                    .to_owned(),
            ),
        };
    }
    if blocked(denied_host) && blocked(denied_ip) {
        return EgressVerdict {
            state: EgressFilterState::Filtered,
            detail: format!(
                "Egress filtering verified: {EGRESS_CONTROL_HOST}={} reachable; {EGRESS_DENIED_HOST}={} and {EGRESS_DENIED_IP}={} blocked.",
                allowed.trim(),
                denied_host.trim(),
                denied_ip.trim()
            ),
            remediation: None,
        };
    }
    EgressVerdict {
        state: EgressFilterState::Inconclusive,
        detail: format!(
            "Unreadable egress probe output (allowed={}, host={}, rawIP={}).",
            allowed.trim(),
            denied_host.trim(),
            denied_ip.trim()
        ),
        remediation: None,
    }
}

struct DockerClient {
    endpoint: DockerEndpoint,
    client: Client,
    api_version: String,
    timeout: Duration,
}

impl DockerClient {
    fn new(
        endpoint: DockerEndpoint,
        api_version: String,
        timeout: Duration,
    ) -> Result<Self, SandboxError> {
        if timeout.is_zero() || !validate_api_version(&api_version) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let mut builder = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(timeout);
        if let DockerEndpoint::Unix(ref socket) = endpoint {
            builder = builder.unix_socket(socket.clone());
        }
        let client = builder
            .build()
            .map_err(|_| SandboxError::InvalidConfiguration)?;
        Ok(Self {
            endpoint,
            client,
            api_version,
            timeout,
        })
    }

    fn build_url(&self, path: &[&str], query: &[(&str, &str)]) -> Result<Url, SandboxError> {
        let mut url = match &self.endpoint {
            DockerEndpoint::Unix(_) => {
                Url::parse("http://docker/").map_err(|_| SandboxError::InvalidConfiguration)?
            }
            DockerEndpoint::Tcp(base) => base.clone(),
        };
        {
            let mut segments = url
                .path_segments_mut()
                .map_err(|_| SandboxError::InvalidConfiguration)?;
            segments.pop_if_empty();
            segments.push(&self.api_version);
            for segment in path {
                if segment.is_empty() || *segment == "." || *segment == ".." {
                    return Err(SandboxError::InvalidConfiguration);
                }
                segments.push(segment);
            }
        }
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query.iter().copied());
        }
        Ok(url)
    }

    async fn request_raw(
        &self,
        method: Method,
        path: &[&str],
        query: &[(&str, &str)],
        json_body: Option<&Value>,
        extra_headers: &[(&str, String)],
        timeout: Option<Duration>,
    ) -> Result<Response, SandboxError> {
        let url = self.build_url(path, query)?;
        let mut request = self.client.request(method, url);
        if let Some(duration) = timeout {
            request = request.timeout(duration);
        }
        for (name, value) in extra_headers {
            request = request.header(*name, value);
        }
        if let Some(body) = json_body {
            request = request.json(body);
        }
        Ok(send(request).await?)
    }

    async fn request_bytes(
        &self,
        method: Method,
        path: &[&str],
        query: &[(&str, &str)],
        content_type: &str,
        body: Vec<u8>,
        timeout: Option<Duration>,
    ) -> Result<Response, SandboxError> {
        let url = self.build_url(path, query)?;
        let mut request = self
            .client
            .request(method, url)
            .header(http::header::CONTENT_TYPE, content_type)
            .body(body);
        if let Some(duration) = timeout {
            request = request.timeout(duration);
        }
        Ok(send(request).await?)
    }

    async fn fetch<T: DeserializeOwned>(
        &self,
        path: &[&str],
        query: &[(&str, &str)],
    ) -> Result<Option<T>, SandboxError> {
        let response = self
            .request_raw(Method::GET, path, query, None, &[], None)
            .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        Ok(Some(json(accepted(response)?).await?))
    }

    async fn mutate(
        &self,
        method: Method,
        path: &[&str],
        query: &[(&str, &str)],
        data: Option<&Value>,
    ) -> Result<(), SandboxError> {
        let response = self
            .request_raw(method, path, query, data, &[], None)
            .await?;
        if response.status() != StatusCode::NOT_MODIFIED {
            accepted(response)?;
        }
        Ok(())
    }

    async fn hijack_exec_start(
        &self,
        exec_id: &str,
        tty: bool,
    ) -> Result<(HijackedStream, Vec<u8>), SandboxError> {
        let body = serde_json::to_vec(&json_value!({
            "Detach": false,
            "Tty": tty,
        }))
        .map_err(|_| SandboxError::InvalidConfiguration)?;
        let path = format!("/{}/exec/{exec_id}/start", self.api_version);
        let mut stream = match &self.endpoint {
            DockerEndpoint::Unix(socket) => {
                let s = tokio::time::timeout(self.timeout, UnixStream::connect(socket))
                    .await
                    .map_err(|_| SandboxError::Timeout)?
                    .map_err(|err| SandboxError::Io(err.to_string()))?;
                HijackedStream::Unix(s)
            }
            DockerEndpoint::Tcp(url) => {
                if url.scheme() != "http" {
                    return Err(SandboxError::Unsupported);
                }
                let host = url.host_str().ok_or(SandboxError::InvalidConfiguration)?;
                let port = url.port_or_known_default().unwrap_or(2375);
                let s = tokio::time::timeout(self.timeout, TcpStream::connect((host, port)))
                    .await
                    .map_err(|_| SandboxError::Timeout)?
                    .map_err(|err| SandboxError::Io(err.to_string()))?;
                HijackedStream::Tcp(s)
            }
        };

        let request = format!(
            "POST {path} HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: {}\r\n\r\n",
            body.len()
        );
        stream
            .write_all(request.as_bytes())
            .await
            .map_err(|err| SandboxError::Io(err.to_string()))?;
        stream
            .write_all(&body)
            .await
            .map_err(|err| SandboxError::Io(err.to_string()))?;
        stream
            .flush()
            .await
            .map_err(|err| SandboxError::Io(err.to_string()))?;

        let mut header_buf = Vec::with_capacity(512);
        let mut chunk = [0u8; 512];
        let header_end = loop {
            let n = tokio::time::timeout(self.timeout, stream.read(&mut chunk))
                .await
                .map_err(|_| SandboxError::Timeout)?
                .map_err(|err| SandboxError::Io(err.to_string()))?;
            if n == 0 {
                return Err(SandboxError::Transport(HttpError::InvalidResponse));
            }
            header_buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = find_subslice(&header_buf, b"\r\n\r\n") {
                break pos + 4;
            }
            if header_buf.len() > 16 * 1024 {
                return Err(SandboxError::Transport(HttpError::InvalidResponse));
            }
        };

        let head = std::str::from_utf8(&header_buf[..header_end])
            .map_err(|_| SandboxError::Transport(HttpError::InvalidResponse))?;
        let status_line = head.lines().next().unwrap_or_default();
        let status_code = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|code| code.parse::<u16>().ok())
            .ok_or(SandboxError::Transport(HttpError::InvalidResponse))?;
        if status_code != 101 && !(200..300).contains(&status_code) {
            return Err(SandboxError::Transport(HttpError::Rejected(status_code)));
        }
        let trailing = header_buf[header_end..].to_vec();
        Ok((stream, trailing))
    }
}

enum HijackedStream {
    Unix(UnixStream),
    Tcp(TcpStream),
}

impl HijackedStream {
    async fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Unix(s) => s.read(buf).await,
            Self::Tcp(s) => s.read(buf).await,
        }
    }

    async fn write_all(&mut self, buf: &[u8]) -> std::io::Result<()> {
        match self {
            Self::Unix(s) => s.write_all(buf).await,
            Self::Tcp(s) => s.write_all(buf).await,
        }
    }

    async fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Unix(s) => s.flush().await,
            Self::Tcp(s) => s.flush().await,
        }
    }

    fn into_split(
        self,
    ) -> (
        Box<dyn AsyncRead + Unpin + Send>,
        Box<dyn AsyncWrite + Unpin + Send>,
    ) {
        match self {
            Self::Unix(s) => {
                let (r, w) = s.into_split();
                (Box::new(r), Box::new(w))
            }
            Self::Tcp(s) => {
                let (r, w) = s.into_split();
                (Box::new(r), Box::new(w))
            }
        }
    }
}

struct ProviderInner {
    docker: DockerClient,
    config: DockerSandboxConfig,
    publish_host_ip: IpAddr,
    owned_label: String,
    project_label: String,
    user_label: String,
    volume_label: String,
    template_ref_label: String,
    template_id_label: String,
    template_label_label: String,
}

/// Full Docker Engine implementation of [`SandboxProvider`] and [`SandboxInventory`].
#[derive(Clone)]
pub struct DockerSandboxProvider {
    inner: Arc<ProviderInner>,
}

impl DockerSandboxProvider {
    pub fn new(config: DockerSandboxConfig) -> Result<Self, SandboxError> {
        if config.label_prefix.is_empty()
            || config.label_prefix.len() > 128
            || !config
                .label_prefix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
            || config.default_image.trim().is_empty()
            || config.network.trim().is_empty()
        {
            return Err(SandboxError::InvalidConfiguration);
        }
        let endpoint = if let Some(ref raw_host) = config.docker_host {
            parse_docker_host(raw_host, config.is_production, config.allow_plain_tcp)?
        } else if let Some(ref socket) = config.socket_path {
            if !socket.is_absolute() {
                return Err(SandboxError::InvalidConfiguration);
            }
            DockerEndpoint::Unix(socket.clone())
        } else if let Ok(env_host) = std::env::var("DOCKER_HOST")
            && !env_host.trim().is_empty()
        {
            parse_docker_host(&env_host, config.is_production, config.allow_plain_tcp)?
        } else {
            DockerEndpoint::Unix(PathBuf::from(DEFAULT_SOCKET_PATH))
        };

        let publish_host_ip = resolve_publish_host_ip(
            Some(&config.publish_host_ip),
            config.is_production,
            config.allow_public_bind,
        )?;
        let _ = resolve_publish_ports(None, &config.default_publish_ports)?;
        let docker = DockerClient::new(endpoint, config.api_version.clone(), config.timeout)?;
        let prefix = config.label_prefix.clone();
        Ok(Self {
            inner: Arc::new(ProviderInner {
                docker,
                config,
                publish_host_ip,
                owned_label: format!("{prefix}.managed"),
                project_label: format!("{prefix}.projectId"),
                user_label: format!("{prefix}.userId"),
                volume_label: format!("{prefix}.volumeName"),
                template_ref_label: format!("{prefix}.templateRef"),
                template_id_label: format!("{prefix}.template.id"),
                template_label_label: format!("{prefix}.template.label"),
            }),
        })
    }

    pub fn from_env() -> Result<Self, SandboxError> {
        let mut config = DockerSandboxConfig::default();
        if let Ok(socket) = std::env::var("DOCKER_SOCKET")
            && !socket.trim().is_empty()
        {
            config.socket_path = Some(PathBuf::from(socket));
        }
        if let Ok(host) = std::env::var("DOCKER_HOST")
            && !host.trim().is_empty()
        {
            config.docker_host = Some(host);
        }
        if let Ok(network) = std::env::var("SANDBOX_DOCKER_NETWORK")
            && !network.trim().is_empty()
        {
            config.network = network;
        }
        if let Ok(ip) = std::env::var("SANDBOX_PUBLISH_HOST_IP")
            && !ip.trim().is_empty()
        {
            config.publish_host_ip = ip;
        }
        if let Ok(registry) = std::env::var("SANDBOX_TEMPLATE_REGISTRY")
            && !registry.trim().is_empty()
        {
            config.template_registry = Some(registry);
        }
        Self::new(config)
    }

    /// Ensure the configured sandbox bridge network exists with ICC disabled.
    ///
    /// Refuses the default `"bridge"` network in production because Docker's
    /// default bridge permits unrestricted inter-container traffic.
    pub async fn ensure_sandbox_network(&self) -> Result<(), SandboxError> {
        let network = self.inner.config.network.trim();
        if self.inner.config.is_production && network == "bridge" {
            return Err(SandboxError::InvalidConfiguration);
        }
        if network == "bridge" || network == "none" || network == "host" {
            return Ok(());
        }
        if self
            .inner
            .docker
            .fetch::<Value>(&["networks", network], &[])
            .await?
            .is_some()
        {
            return Ok(());
        }
        let payload = json_value!({
            "Name": network,
            "Driver": "bridge",
            "CheckDuplicate": true,
            "Options": {
                "com.docker.network.bridge.enable_icc": "false"
            },
            "Labels": {
                self.inner.owned_label.as_str(): "true"
            }
        });
        let response = self
            .inner
            .docker
            .request_raw(
                Method::POST,
                &["networks", "create"],
                &[],
                Some(&payload),
                &[],
                None,
            )
            .await?;
        if response.status() == StatusCode::CONFLICT {
            return Ok(());
        }
        accepted(response)?;
        Ok(())
    }

    fn describe_record(&self, info: ContainerInspect) -> Option<Descriptor> {
        let labels = info.config.labels.unwrap_or_default();
        if labels
            .get(&self.inner.owned_label)
            .is_none_or(|v| v != "true")
        {
            return None;
        }
        let ports = extract_ports(&info.network_settings, self.inner.publish_host_ip);
        let volume_name = labels.get(&self.inner.volume_label).cloned().or_else(|| {
            info.mounts
                .into_iter()
                .find(|mount| mount.kind == "volume")
                .and_then(|mount| mount.name)
        });
        let status = map_container_status(&info.state);
        Some(Descriptor {
            id: info.id,
            project_id: labels.get(&self.inner.project_label).cloned(),
            status,
            labels,
            created_at: info.created.and_then(|ts| ts.parse().ok()),
            started_at: info
                .state
                .started_at
                .filter(|ts| !ts.starts_with("0001-01-01T00:00:00"))
                .and_then(|ts| ts.parse().ok()),
            template_ref: info.config.image.or(info.image),
            volume_name,
            ports,
        })
    }

    fn build_sandbox(&self, info: ContainerInspect) -> Option<Arc<DockerSandbox>> {
        let labels = info.config.labels.as_ref()?;
        if labels
            .get(&self.inner.owned_label)
            .is_none_or(|v| v != "true")
        {
            return None;
        }
        let ports = extract_ports(&info.network_settings, self.inner.publish_host_ip);
        let status = map_container_status(&info.state);
        Some(Arc::new(DockerSandbox {
            inner: Arc::clone(&self.inner),
            id: info.id,
            status: StdMutex::new(status),
            ports: StdMutex::new(ports),
            watchers: StdMutex::new(Vec::new()),
        }))
    }

    async fn managed_container_images(&self) -> Result<HashSet<String>, SandboxError> {
        let filters = json_value!({
            "label": [format!("{}=true", self.inner.owned_label)]
        })
        .to_string();
        let containers: Vec<ContainerSummary> = self
            .inner
            .docker
            .fetch(
                &["containers", "json"],
                &[("all", "true"), ("filters", &filters)],
            )
            .await?
            .unwrap_or_default();
        let mut refs = HashSet::new();
        for c in containers {
            if let Some(image) = c.image {
                refs.insert(image);
            }
            if let Some(image_id) = c.image_id {
                refs.insert(image_id);
            }
            if let Some(labels) = c.labels
                && let Some(tref) = labels.get(&self.inner.template_ref_label)
            {
                refs.insert(tref.clone());
            }
        }
        Ok(refs)
    }

    fn template_ref_for(id: &str) -> String {
        format!("{TEMPLATE_REPO_PREFIX}{id}:latest")
    }

    fn registry_auth_headers(&self) -> Result<Vec<(&'static str, String)>, SandboxError> {
        match &self.inner.config.template_registry_auth {
            Some(auth) => Ok(vec![("X-Registry-Auth", auth.encode_header()?)]),
            None => Ok(Vec::new()),
        }
    }

    async fn describe_internal(&self, id: &str) -> Result<Option<Descriptor>, SandboxError> {
        validate_identifier(id)?;
        let record: Option<ContainerInspect> = self
            .inner
            .docker
            .fetch(&["containers", id, "json"], &[])
            .await?;
        Ok(record.and_then(|info| self.describe_record(info)))
    }

    async fn find_internal(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        let mut labels = vec![format!("{}=true", self.inner.owned_label)];
        labels.extend(query.labels.iter().map(|(k, v)| format!("{k}={v}")));
        if let Some(project) = &query.project_id {
            labels.push(format!("{}={project}", self.inner.project_label));
        }
        let filters = json_value!({ "label": labels }).to_string();
        let listings: Vec<ContainerSummary> = self
            .inner
            .docker
            .fetch(
                &["containers", "json"],
                &[("all", "true"), ("filters", &filters)],
            )
            .await?
            .ok_or(SandboxError::Transport(HttpError::InvalidResponse))?;
        let mut out = Vec::new();
        for item in listings {
            if let Some(desc) = self
                .describe_internal(&item.id)
                .await?
                .filter(|d| query.matches(d))
            {
                out.push(desc);
            }
        }
        Ok(out)
    }
}

#[async_trait]
impl SandboxInventory for DockerSandboxProvider {
    fn name(&self) -> &'static str {
        "docker"
    }

    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError> {
        self.describe_internal(id).await
    }

    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        self.find_internal(query).await
    }
}

#[async_trait]
impl SandboxProvider for DockerSandboxProvider {
    fn name(&self) -> &str {
        "docker"
    }

    fn hosting_capabilities(&self) -> Option<ProductionHostingCapabilities> {
        Some(ProductionHostingCapabilities {
            long_lived: true,
            routable: false,
        })
    }

    fn default_idle_action(&self) -> Option<SandboxIdleAction> {
        Some(SandboxIdleAction::Stop)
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
                | ProviderCapability::PublishTemplate
                | ProviderCapability::FetchTemplate
                | ProviderCapability::Describe
                | ProviderCapability::Find
                | ProviderCapability::Capacity
                | ProviderCapability::VerifyEgress
        )
    }

    async fn create(&self, config: SandboxConfig) -> Result<Arc<dyn Sandbox>, SandboxError> {
        if config.project_id.trim().is_empty() {
            return Err(SandboxError::InvalidConfiguration);
        }
        let binds = if let Some(ref volume_name) = config.volume_name {
            validate_identifier(volume_name)?;
            let mount_path = config
                .volume_mount_path
                .as_deref()
                .filter(|path| path.starts_with('/') && *path != "/")
                .ok_or(SandboxError::MissingVolumeMount)?;
            vec![format!("{volume_name}:{mount_path}")]
        } else {
            Vec::new()
        };

        self.ensure_sandbox_network().await?;

        let image = if let Some(ref template_id) = config.template_id {
            validate_identifier(template_id)?;
            if let Some(template) = self.get_template(template_id).await? {
                template.template_ref
            } else {
                Self::template_ref_for(template_id)
            }
        } else {
            config
                .image
                .clone()
                .filter(|img| !img.trim().is_empty())
                .unwrap_or_else(|| self.inner.config.default_image.clone())
        };

        let ports = resolve_publish_ports(
            config.publish_ports.as_deref(),
            &self.inner.config.default_publish_ports,
        )?;
        let mut exposed_ports = Map::new();
        let mut port_bindings = Map::new();
        for port in &ports {
            let key = format!("{port}/tcp");
            exposed_ports.insert(key.clone(), json_value!({}));
            port_bindings.insert(
                key,
                json_value!([{ "HostIp": self.inner.publish_host_ip.to_string(), "HostPort": "" }]),
            );
        }

        let mut labels = config.labels.unwrap_or_default();
        labels.insert(self.inner.owned_label.clone(), "true".to_owned());
        labels.insert(self.inner.project_label.clone(), config.project_id.clone());
        labels.insert(self.inner.template_ref_label.clone(), image.clone());
        if let Some(ref volume_name) = config.volume_name {
            labels.insert(self.inner.volume_label.clone(), volume_name.clone());
        }

        let mut env_map = BTreeMap::new();
        if let Some(env) = config.env {
            env_map.extend(env);
        }
        if let Some(self_env) = config.self_delivered_env {
            env_map.extend(self_env);
        }
        let env: Vec<String> = env_map
            .into_iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect();

        let resources = config
            .resources
            .unwrap_or_else(|| self.inner.config.default_resources.clone());
        let mut host_config = Map::new();
        host_config.insert(
            "NetworkMode".to_owned(),
            Value::String(self.inner.config.network.clone()),
        );
        host_config.insert("PortBindings".to_owned(), Value::Object(port_bindings));
        if !binds.is_empty() {
            host_config.insert("Binds".to_owned(), json_value!(binds));
        }
        if resources.cpu.is_finite() && resources.cpu > 0.0 {
            host_config.insert(
                "NanoCpus".to_owned(),
                json_value!((resources.cpu * 1_000_000_000.0).round() as u64),
            );
        }
        if resources.memory_mb > 0 {
            let mem_bytes = resources.memory_mb.saturating_mul(1024 * 1024);
            host_config.insert("Memory".to_owned(), json_value!(mem_bytes));
            host_config.insert(
                "MemorySwap".to_owned(),
                json_value!(mem_bytes.saturating_mul(2)),
            );
        }
        if let Some(pids) = resources.pids_limit {
            host_config.insert("PidsLimit".to_owned(), json_value!(pids));
        }
        if let Some(restart) = config.restart_policy {
            let name = match restart {
                RestartPolicy::No => "no",
                RestartPolicy::OnFailure => "on-failure",
                RestartPolicy::Always => "always",
            };
            host_config.insert("RestartPolicy".to_owned(), json_value!({ "Name": name }));
        }

        let mut body = Map::new();
        body.insert("Image".to_owned(), Value::String(image));
        body.insert("Env".to_owned(), json_value!(env));
        body.insert("Labels".to_owned(), json_value!(labels));
        body.insert("ExposedPorts".to_owned(), Value::Object(exposed_ports));
        body.insert("HostConfig".to_owned(), Value::Object(host_config));
        if let Some(cmd) = config.command
            && !cmd.is_empty()
        {
            body.insert("Cmd".to_owned(), json_value!(cmd));
        }

        let created_resp = self
            .inner
            .docker
            .request_raw(
                Method::POST,
                &["containers", "create"],
                &[],
                Some(&Value::Object(body)),
                &[],
                None,
            )
            .await?;
        let created: CreateContainerResponse = json(accepted(created_resp)?).await?;
        if created.id.is_empty() {
            return Err(SandboxError::Transport(HttpError::InvalidResponse));
        }

        if let Err(err) = self
            .inner
            .docker
            .mutate(
                Method::POST,
                &["containers", &created.id, "start"],
                &[],
                None,
            )
            .await
        {
            let _ = self.destroy(&created.id).await;
            return Err(err);
        }

        let inspect: ContainerInspect = self
            .inner
            .docker
            .fetch(&["containers", &created.id, "json"], &[])
            .await?
            .ok_or(SandboxError::Transport(HttpError::InvalidResponse))?;
        let sandbox = self
            .build_sandbox(inspect)
            .ok_or(SandboxError::Transport(HttpError::InvalidResponse))?;
        Ok(sandbox)
    }

    async fn get(&self, id: &str) -> Result<Option<Arc<dyn Sandbox>>, SandboxError> {
        validate_identifier(id)?;
        let inspect: Option<ContainerInspect> = self
            .inner
            .docker
            .fetch(&["containers", id, "json"], &[])
            .await?;
        Ok(inspect
            .and_then(|info| self.build_sandbox(info))
            .map(|sandbox| sandbox as Arc<dyn Sandbox>))
    }

    async fn read_only(&self, id: &str) -> Result<Option<Arc<dyn Sandbox>>, SandboxError> {
        validate_identifier(id)?;
        let inspect: Option<ContainerInspect> = self
            .inner
            .docker
            .fetch(&["containers", id, "json"], &[])
            .await?;
        Ok(inspect.and_then(|info| {
            self.build_sandbox(info).map(|sandbox| {
                Arc::new(DockerReadOnlySandbox { inner: sandbox }) as Arc<dyn Sandbox>
            })
        }))
    }

    async fn list(&self, user_id: &str) -> Result<Vec<Arc<dyn Sandbox>>, SandboxError> {
        let mut label_filters = vec![format!("{}=true", self.inner.owned_label)];
        if !user_id.trim().is_empty() {
            label_filters.push(format!("{}={user_id}", self.inner.user_label));
        }
        let filters = json_value!({ "label": label_filters }).to_string();
        let summaries: Vec<ContainerSummary> = self
            .inner
            .docker
            .fetch(
                &["containers", "json"],
                &[("all", "true"), ("filters", &filters)],
            )
            .await?
            .unwrap_or_default();
        let mut out = Vec::new();
        for summary in summaries {
            if let Some(sandbox) = self.get(&summary.id).await? {
                out.push(sandbox);
            }
        }
        Ok(out)
    }

    async fn destroy(&self, id: &str) -> Result<(), SandboxError> {
        validate_identifier(id)?;
        let response = self
            .inner
            .docker
            .request_raw(
                Method::DELETE,
                &["containers", id],
                &[("force", "true")],
                None,
                &[],
                None,
            )
            .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(());
        }
        accepted(response)?;
        Ok(())
    }

    async fn activate(
        &self,
        _id: &str,
        _opts: Option<ActivateOptions>,
    ) -> Result<Arc<dyn Sandbox>, SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn create_volume(&self, name: &str) -> Result<(), SandboxError> {
        validate_identifier(name)?;
        let payload = json_value!({
            "Name": name,
            "Labels": {
                self.inner.owned_label.as_str(): "true"
            }
        });
        self.inner
            .docker
            .mutate(Method::POST, &["volumes", "create"], &[], Some(&payload))
            .await
    }

    async fn remove_volume(&self, name: &str) -> Result<(), SandboxError> {
        validate_identifier(name)?;
        let response = self
            .inner
            .docker
            .request_raw(Method::DELETE, &["volumes", name], &[], None, &[], None)
            .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(());
        }
        accepted(response)?;
        Ok(())
    }

    async fn volume_exists(&self, name: &str) -> Result<bool, SandboxError> {
        validate_identifier(name)?;
        Ok(self
            .inner
            .docker
            .fetch::<Value>(&["volumes", name], &[])
            .await?
            .is_some())
    }

    async fn list_volumes(
        &self,
        opts: Option<ListVolumesOptions>,
    ) -> Result<Vec<VolumeInfo>, SandboxError> {
        let listed: VolumeListResponse = self
            .inner
            .docker
            .fetch(&["volumes"], &[])
            .await?
            .ok_or(SandboxError::Transport(HttpError::InvalidResponse))?;
        let dangling_filter = json_value!({ "dangling": ["true"] }).to_string();
        let unattached: Option<HashSet<String>> = self
            .inner
            .docker
            .fetch::<VolumeListResponse>(&["volumes"], &[("filters", &dangling_filter)])
            .await
            .ok()
            .flatten()
            .map(|resp| {
                resp.volumes
                    .unwrap_or_default()
                    .into_iter()
                    .map(|volume| volume.name)
                    .collect()
            });
        let mut out = Vec::new();
        for volume in listed.volumes.unwrap_or_default() {
            if let Some(prefix) = opts.as_ref().and_then(|o| o.name_prefix.as_deref())
                && !volume.name.starts_with(prefix)
            {
                continue;
            }
            let attached = match &unattached {
                None => true,
                Some(dangling) => !dangling.contains(&volume.name),
            };
            if let Some(want_attached) = opts.as_ref().and_then(|o| o.attached)
                && attached != want_attached
            {
                continue;
            }
            let size_bytes = volume
                .usage_data
                .and_then(|u| u.size)
                .filter(|&s| s >= 0)
                .map(|s| s as u64);
            out.push(VolumeInfo {
                name: volume.name,
                attached,
                created_at: volume.created_at.and_then(|ts| ts.parse().ok()),
                size_bytes,
            });
        }
        Ok(out)
    }

    async fn commit_template(
        &self,
        opts: CommitTemplateOptions,
    ) -> Result<SandboxTemplate, SandboxError> {
        validate_identifier(&opts.sandbox_id)?;
        validate_identifier(&opts.template_id)?;
        let inspect: ContainerInspect = self
            .inner
            .docker
            .fetch(&["containers", &opts.sandbox_id, "json"], &[])
            .await?
            .ok_or(SandboxError::NotFound)?;

        if let Some(ref capture_paths) = opts.capture_paths {
            for mount in &inspect.mounts {
                if mount.kind == "volume"
                    && let Some(ref dest) = mount.destination
                {
                    let normalized = dest.trim_end_matches('/');
                    for path in capture_paths {
                        let p = path.trim_end_matches('/');
                        if p == normalized || p.starts_with(&format!("{normalized}/")) {
                            return Err(SandboxError::Unsupported);
                        }
                    }
                }
            }
        }

        let repo = format!("{TEMPLATE_REPO_PREFIX}{}", opts.template_id);
        let template_ref = Self::template_ref_for(&opts.template_id);
        let mut commit_labels = Map::new();
        commit_labels.insert(self.inner.owned_label.clone(), Value::String("true".into()));
        commit_labels.insert(
            self.inner.template_id_label.clone(),
            Value::String(opts.template_id.clone()),
        );
        if let Some(ref label) = opts.label {
            commit_labels.insert(
                self.inner.template_label_label.clone(),
                Value::String(label.clone()),
            );
        }
        let body = json_value!({ "Labels": commit_labels });
        let response = self
            .inner
            .docker
            .request_raw(
                Method::POST,
                &["commit"],
                &[
                    ("container", &opts.sandbox_id),
                    ("repo", &repo),
                    ("tag", "latest"),
                ],
                Some(&body),
                &[],
                None,
            )
            .await?;
        let committed: CommitResponse = json(accepted(response)?).await?;
        if committed.id.is_empty() {
            return Err(SandboxError::Transport(HttpError::InvalidResponse));
        }

        let image_info: Option<ImageInspect> = self
            .inner
            .docker
            .fetch(&["images", &template_ref, "json"], &[])
            .await
            .ok()
            .flatten();

        Ok(SandboxTemplate {
            id: opts.template_id,
            template_ref,
            created_at: image_info
                .as_ref()
                .and_then(|img| img.created.as_deref())
                .and_then(|ts| ts.parse().ok())
                .unwrap_or_else(|| std::time::SystemTime::now().into()),
            size_bytes: image_info.and_then(|img| img.size),
            label: opts.label,
            in_use: true,
        })
    }

    async fn get_template(&self, id: &str) -> Result<Option<SandboxTemplate>, SandboxError> {
        validate_identifier(id)?;
        let template_ref = Self::template_ref_for(id);
        let Some(img) = self
            .inner
            .docker
            .fetch::<ImageInspect>(&["images", &template_ref, "json"], &[])
            .await?
        else {
            return Ok(None);
        };
        let in_use_refs = self.managed_container_images().await?;
        let in_use = in_use_refs.contains(&template_ref) || in_use_refs.contains(&img.id);
        let label = img
            .config
            .and_then(|cfg| cfg.labels)
            .and_then(|labels| labels.get(&self.inner.template_label_label).cloned());
        Ok(Some(SandboxTemplate {
            id: id.to_owned(),
            template_ref,
            created_at: img
                .created
                .as_deref()
                .and_then(|ts| ts.parse().ok())
                .unwrap_or_else(|| std::time::SystemTime::now().into()),
            size_bytes: img.size,
            label,
            in_use,
        }))
    }

    async fn list_templates(
        &self,
        opts: Option<ListTemplatesOptions>,
    ) -> Result<Vec<SandboxTemplate>, SandboxError> {
        let filters = json_value!({
            "label": [self.inner.template_id_label.as_str()]
        })
        .to_string();
        let images: Vec<ImageSummary> = self
            .inner
            .docker
            .fetch(&["images", "json"], &[("filters", &filters)])
            .await?
            .unwrap_or_default();
        let in_use_refs = self.managed_container_images().await?;
        let prefix = opts.as_ref().and_then(|o| o.id_prefix.as_deref());
        let mut out = Vec::new();
        for img in images {
            let labels = img.labels.unwrap_or_default();
            let Some(id) = labels.get(&self.inner.template_id_label).cloned() else {
                continue;
            };
            if let Some(p) = prefix
                && !id.starts_with(p)
            {
                continue;
            }
            let template_ref = img
                .repo_tags
                .as_ref()
                .and_then(|tags| tags.first())
                .cloned()
                .unwrap_or_else(|| Self::template_ref_for(&id));
            let in_use = in_use_refs.contains(&template_ref) || in_use_refs.contains(&img.id);
            let created_at = img
                .created
                .and_then(|secs| u64::try_from(secs).ok())
                .map(|secs| (std::time::UNIX_EPOCH + Duration::from_secs(secs)).into())
                .unwrap_or_else(|| std::time::SystemTime::now().into());
            out.push(SandboxTemplate {
                id,
                template_ref,
                created_at,
                size_bytes: img.size.and_then(|s| u64::try_from(s).ok()),
                label: labels.get(&self.inner.template_label_label).cloned(),
                in_use,
            });
        }
        Ok(out)
    }

    async fn remove_template(&self, id: &str) -> Result<(), SandboxError> {
        validate_identifier(id)?;
        let Some(template) = self.get_template(id).await? else {
            return Ok(());
        };
        if template.in_use {
            return Err(SandboxError::ExecutionFailed(format!(
                "Template '{id}' is currently in use by a sandbox container."
            )));
        }
        let response = self
            .inner
            .docker
            .request_raw(
                Method::DELETE,
                &["images", &template.template_ref],
                &[],
                None,
                &[],
                None,
            )
            .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(());
        }
        accepted(response)?;
        Ok(())
    }

    async fn publish_template(&self, id: &str, remote_ref: &str) -> Result<(), SandboxError> {
        validate_identifier(id)?;
        if remote_ref.trim().is_empty() {
            return Err(SandboxError::InvalidConfiguration);
        }
        let local_ref = Self::template_ref_for(id);
        let (repo, tag) = split_image(remote_ref.trim());
        let tag = tag.unwrap_or("latest");
        self.inner
            .docker
            .mutate(
                Method::POST,
                &["images", &local_ref, "tag"],
                &[("repo", repo), ("tag", tag)],
                None,
            )
            .await?;
        let headers = self.registry_auth_headers()?;
        let response = self
            .inner
            .docker
            .request_raw(
                Method::POST,
                &["images", repo, "push"],
                &[("tag", tag)],
                None,
                &headers,
                None,
            )
            .await?;
        let stream_bytes = body_with_limit(accepted(response)?, 8 * 1024 * 1024).await?;
        check_ndjson_stream(&stream_bytes)?;
        Ok(())
    }

    async fn fetch_template(
        &self,
        id: &str,
        remote_ref: &str,
    ) -> Result<SandboxTemplate, SandboxError> {
        validate_identifier(id)?;
        if remote_ref.trim().is_empty() {
            return Err(SandboxError::InvalidConfiguration);
        }
        let (from_image, tag) = split_image(remote_ref.trim());
        let mut query = vec![("fromImage", from_image)];
        if let Some(tag) = tag {
            query.push(("tag", tag));
        }
        let headers = self.registry_auth_headers()?;
        let response = self
            .inner
            .docker
            .request_raw(
                Method::POST,
                &["images", "create"],
                &query,
                None,
                &headers,
                None,
            )
            .await?;
        let stream_bytes = body_with_limit(accepted(response)?, 8 * 1024 * 1024).await?;
        check_ndjson_stream(&stream_bytes)?;

        let local_repo = format!("{TEMPLATE_REPO_PREFIX}{id}");
        self.inner
            .docker
            .mutate(
                Method::POST,
                &["images", remote_ref.trim(), "tag"],
                &[("repo", &local_repo), ("tag", "latest")],
                None,
            )
            .await?;
        self.get_template(id)
            .await?
            .ok_or(SandboxError::Transport(HttpError::InvalidResponse))
    }

    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError> {
        self.describe_internal(id).await
    }

    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        self.find_internal(query).await
    }

    async fn capacity(&self) -> Result<SandboxCapacity, SandboxError> {
        let memory_bytes = read_linux_available_memory();
        let (disk_bytes, inodes) = read_root_fs_headroom();
        let headroom = SandboxHeadroom {
            disk_bytes,
            inodes,
            memory_bytes,
        };
        let mut blockers = Vec::new();
        if let Some(mem) = memory_bytes
            && mem < self.inner.config.min_available_memory_bytes
        {
            blockers.push(format!(
                "available memory {}B < {}B",
                mem, self.inner.config.min_available_memory_bytes
            ));
        }
        if let Some(disk) = disk_bytes
            && disk < self.inner.config.min_free_disk_bytes
        {
            blockers.push(format!(
                "free disk {}B < {}B",
                disk, self.inner.config.min_free_disk_bytes
            ));
        }
        if let Some(free_inodes) = inodes
            && free_inodes < self.inner.config.min_free_inodes
        {
            blockers.push(format!(
                "free inodes {} < {}",
                free_inodes, self.inner.config.min_free_inodes
            ));
        }
        let admits = if memory_bytes.is_none() && disk_bytes.is_none() && inodes.is_none() {
            None
        } else {
            Some(blockers.is_empty())
        };
        let detail = if blockers.is_empty() {
            "Host has sufficient memory, disk, and inode headroom.".to_owned()
        } else {
            format!("Capacity below threshold: {}", blockers.join("; "))
        };
        Ok(SandboxCapacity {
            admits,
            detail,
            headroom,
        })
    }

    async fn verify_egress(&self) -> Result<EgressVerdict, SandboxError> {
        let image = self
            .inner
            .config
            .egress_probe_image
            .clone()
            .unwrap_or_else(|| self.inner.config.default_image.clone());
        let probe = match self
            .create(SandboxConfig {
                project_id: format!("egress-probe-{}", Uuid::new_v4().simple()),
                image: Some(image),
                command: Some(vec!["sleep".to_owned(), "60".to_owned()]),
                publish_ports: Some(Vec::new()),
                ..SandboxConfig::default()
            })
            .await
        {
            Ok(sandbox) => sandbox,
            Err(err) => {
                return Ok(EgressVerdict {
                    state: EgressFilterState::Inconclusive,
                    detail: format!("Failed to start egress probe container: {err}"),
                    remediation: Some(
                        "Ensure the Docker daemon is reachable and the probe image exists."
                            .to_owned(),
                    ),
                });
            }
        };

        let probe_id = probe.id().to_owned();
        let probe_opts = Some(ExecOptions {
            timeout: Some(12_000),
            ..ExecOptions::default()
        });
        let run_probe = |target: &str, insecure: bool| {
            let flag = if insecure { "--insecure " } else { "" };
            format!(
                "curl --noproxy '*' --silent --head --max-time 8 --output /dev/null --write-out '%{{http_code}}' {flag}{}",
                shell_quote(&format!("https://{target}/"))
            )
        };

        let allowed = probe
            .exec(&run_probe(EGRESS_CONTROL_HOST, false), probe_opts.clone())
            .await
            .map(|r| r.stdout)
            .unwrap_or_default();
        let denied_host = probe
            .exec(&run_probe(EGRESS_DENIED_HOST, true), probe_opts.clone())
            .await
            .map(|r| r.stdout)
            .unwrap_or_default();
        let denied_ip = probe
            .exec(&run_probe(EGRESS_DENIED_IP, true), probe_opts)
            .await
            .map(|r| r.stdout)
            .unwrap_or_default();

        let _ = self.destroy(&probe_id).await;
        Ok(classify_egress_probe(&allowed, &denied_host, &denied_ip))
    }
}

/// Running or stopped Docker container backing one [`Sandbox`] instance.
pub struct DockerSandbox {
    inner: Arc<ProviderInner>,
    id: String,
    status: StdMutex<Status>,
    ports: StdMutex<Vec<Port>>,
    watchers: StdMutex<Vec<FileChangeCallback>>,
}

impl DockerSandbox {
    fn set_status(&self, status: Status) {
        if let Ok(mut guard) = self.status.lock() {
            *guard = status;
        }
    }

    fn emit_file_change(&self, change_type: FileChangeType, path: &str) {
        let event = FileChangeEvent {
            change_type,
            path: path.to_owned(),
        };
        let callbacks = self
            .watchers
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        for cb in callbacks {
            cb(&event);
        }
    }

    async fn refresh_ports(&self) {
        if let Ok(Some(inspect)) = self
            .inner
            .docker
            .fetch::<ContainerInspect>(&["containers", &self.id, "json"], &[])
            .await
        {
            self.set_status(map_container_status(&inspect.state));
            let ports = extract_ports(&inspect.network_settings, self.inner.publish_host_ip);
            if let Ok(mut guard) = self.ports.lock() {
                *guard = ports;
            }
        }
    }

    async fn exec_with_user(
        &self,
        command: &str,
        opts: Option<ExecOptions>,
        user: Option<&str>,
    ) -> Result<ExecResult, SandboxError> {
        if command.trim().is_empty() || command.contains('\0') {
            return Err(SandboxError::InvalidConfiguration);
        }
        let opts = opts.unwrap_or_default();
        let timeout_ms = opts.timeout.unwrap_or(DEFAULT_EXEC_TIMEOUT_MS);
        let timeout = Duration::from_millis(timeout_ms.max(1));

        let mut payload = Map::new();
        payload.insert("AttachStdout".to_owned(), Value::Bool(true));
        payload.insert("AttachStderr".to_owned(), Value::Bool(true));
        payload.insert("Tty".to_owned(), Value::Bool(false));
        payload.insert("Cmd".to_owned(), json_value!(["/bin/sh", "-c", command]));
        if let Some(ref cwd) = opts.cwd
            && !cwd.trim().is_empty()
        {
            payload.insert("WorkingDir".to_owned(), Value::String(cwd.clone()));
        }
        if let Some(ref env) = opts.env
            && !env.is_empty()
        {
            let entries: Vec<String> = env.iter().map(|(k, v)| format!("{k}={v}")).collect();
            payload.insert("Env".to_owned(), json_value!(entries));
        }
        if let Some(u) = user {
            payload.insert("User".to_owned(), Value::String(u.to_owned()));
        }
        let payload = Value::Object(payload);

        let mut resp = self
            .inner
            .docker
            .request_raw(
                Method::POST,
                &["containers", &self.id, "exec"],
                &[],
                Some(&payload),
                &[],
                Some(timeout),
            )
            .await?;

        if resp.status() == StatusCode::CONFLICT {
            self.wake().await?;
            resp = self
                .inner
                .docker
                .request_raw(
                    Method::POST,
                    &["containers", &self.id, "exec"],
                    &[],
                    Some(&payload),
                    &[],
                    Some(timeout),
                )
                .await?;
        }
        let created: ExecCreateResponse = json(accepted(resp)?).await?;
        if created.id.is_empty() {
            return Err(SandboxError::Transport(HttpError::InvalidResponse));
        }

        let start_resp = self
            .inner
            .docker
            .request_raw(
                Method::POST,
                &["exec", &created.id, "start"],
                &[],
                Some(&json_value!({ "Detach": false, "Tty": false })),
                &[],
                Some(timeout),
            )
            .await?;
        let raw_output = body_with_limit(accepted(start_resp)?, 16 * 1024 * 1024).await?;
        let (stdout, stderr) = demux_docker_stream(&raw_output);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let exit_code = loop {
            let inspect: ExecInspectResponse = self
                .inner
                .docker
                .fetch(&["exec", &created.id, "json"], &[])
                .await?
                .ok_or(SandboxError::Transport(HttpError::InvalidResponse))?;
            if !inspect.running {
                break inspect.exit_code.unwrap_or(0);
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(SandboxError::Timeout);
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        };

        Ok(ExecResult {
            stdout,
            stderr,
            exit_code,
        })
    }
}

#[async_trait]
impl Sandbox for DockerSandbox {
    fn id(&self) -> &str {
        &self.id
    }

    fn status(&self) -> Status {
        self.status
            .lock()
            .map(|guard| *guard)
            .unwrap_or(Status::Stopped)
    }

    fn preview_url(&self) -> Option<String> {
        self.get_preview_url(None)
    }

    async fn start(&self) -> Result<(), SandboxError> {
        self.inner
            .docker
            .mutate(Method::POST, &["containers", &self.id, "start"], &[], None)
            .await?;
        self.set_status(Status::Running);
        self.refresh_ports().await;
        Ok(())
    }

    async fn stop(&self) -> Result<(), SandboxError> {
        self.inner
            .docker
            .mutate(Method::POST, &["containers", &self.id, "stop"], &[], None)
            .await?;
        self.set_status(Status::Stopped);
        Ok(())
    }

    async fn sleep(&self) -> Result<(), SandboxError> {
        self.inner
            .docker
            .mutate(Method::POST, &["containers", &self.id, "pause"], &[], None)
            .await?;
        self.set_status(Status::Sleeping);
        Ok(())
    }

    async fn wake(&self) -> Result<(), SandboxError> {
        let resp = self
            .inner
            .docker
            .request_raw(
                Method::POST,
                &["containers", &self.id, "unpause"],
                &[],
                None,
                &[],
                None,
            )
            .await?;
        if resp.status().is_success() || resp.status() == StatusCode::NOT_MODIFIED {
            self.set_status(Status::Running);
            self.refresh_ports().await;
            return Ok(());
        }
        self.start().await
    }

    async fn exec(
        &self,
        command: &str,
        opts: Option<ExecOptions>,
    ) -> Result<ExecResult, SandboxError> {
        self.exec_with_user(command, opts, None).await
    }

    async fn read_file(&self, path: &str) -> Result<String, SandboxError> {
        let bytes = self.read_file_bytes(path).await?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    async fn read_file_bytes(&self, path: &str) -> Result<Vec<u8>, SandboxError> {
        validate_guest_path(path, false)?;
        let cmd = format!(
            "if [ ! -e {p} ]; then exit 44; fi; base64 < {p}",
            p = shell_quote(path)
        );
        let result = self.exec(&cmd, None).await?;
        if result.exit_code == 44 {
            return Err(SandboxError::NotFound);
        }
        if result.exit_code != 0 {
            return Err(SandboxError::ExecutionFailed(format!(
                "read_file({path}) failed with exit code {}: {}",
                result.exit_code,
                result.stderr.trim()
            )));
        }
        base64_decode(&result.stdout)
            .ok_or_else(|| SandboxError::Io(format!("invalid base64 reading {path}")))
    }

    async fn write_file(&self, path: &str, content: &str) -> Result<(), SandboxError> {
        self.write_file_bytes(path, content.as_bytes()).await
    }

    async fn write_file_bytes(&self, path: &str, content: &[u8]) -> Result<(), SandboxError> {
        validate_guest_path(path, false)?;
        let parent = Path::new(path)
            .parent()
            .and_then(Path::to_str)
            .unwrap_or("/");
        let quoted_path = shell_quote(path);
        let mkdir_cmd = format!("mkdir -p {} && : > {}", shell_quote(parent), quoted_path);
        let prep = self.exec(&mkdir_cmd, None).await?;
        if prep.exit_code != 0 {
            return Err(SandboxError::ExecutionFailed(format!(
                "write_file({path}) mkdir failed: {}",
                prep.stderr.trim()
            )));
        }
        for chunk in content.chunks(BASE64_CHUNK_RAW_BYTES) {
            let encoded = base64_encode(chunk);
            let cmd = format!(
                "printf '%s' {} | base64 -d >> {}",
                shell_quote(&encoded),
                quoted_path
            );
            let res = self.exec(&cmd, None).await?;
            if res.exit_code != 0 {
                return Err(SandboxError::ExecutionFailed(format!(
                    "write_file({path}) chunk failed: {}",
                    res.stderr.trim()
                )));
            }
        }
        self.emit_file_change(FileChangeType::Modify, path);
        Ok(())
    }

    async fn read_dir(&self, path: &str) -> Result<Vec<DirEntry>, SandboxError> {
        validate_guest_path(path, true)?;
        let quoted = shell_quote(path);
        let script = format!(
            "if [ ! -d {quoted} ]; then exit 44; fi; \
             for p in {quoted}/* {quoted}/.[!.]* {quoted}/..?*; do \
               [ -e \"$p\" ] || [ -L \"$p\" ] || continue; \
               name=\"${{p##*/}}\"; \
               if [ -d \"$p\" ]; then t=d; else t=f; fi; \
               sz=$(stat -c %s \"$p\" 2>/dev/null || wc -c < \"$p\" 2>/dev/null || echo 0); \
               if [ -L \"$p\" ]; then lk=$(readlink \"$p\" 2>/dev/null || true); else lk=''; fi; \
               printf '%s\\t%s\\t%s\\t%s\\n' \"$t\" \"$sz\" \"$name\" \"$lk\"; \
             done"
        );
        let res = self.exec(&script, None).await?;
        if res.exit_code == 44 {
            return Err(SandboxError::NotFound);
        }
        if res.exit_code != 0 {
            return Err(SandboxError::ExecutionFailed(format!(
                "read_dir({path}) failed: {}",
                res.stderr.trim()
            )));
        }
        let mut entries = Vec::new();
        for line in res.stdout.lines() {
            if line.is_empty() {
                continue;
            }
            let mut parts = line.splitn(4, '\t');
            let kind = parts.next().unwrap_or_default();
            let size = parts.next().and_then(|s| s.parse::<u64>().ok());
            let name = parts.next().unwrap_or_default().to_owned();
            let symlink = parts.next().filter(|s| !s.is_empty()).map(str::to_owned);
            if name.is_empty() || name == "." || name == ".." {
                continue;
            }
            entries.push(DirEntry {
                name,
                entry_type: if kind == "d" {
                    DirEntryType::Directory
                } else {
                    DirEntryType::File
                },
                size,
                symlink_target: symlink,
            });
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    }

    async fn delete_file(&self, path: &str) -> Result<(), SandboxError> {
        validate_guest_path(path, false)?;
        let res = self
            .exec(&format!("rm -rf -- {}", shell_quote(path)), None)
            .await?;
        if res.exit_code != 0 {
            return Err(SandboxError::ExecutionFailed(format!(
                "delete_file({path}) failed: {}",
                res.stderr.trim()
            )));
        }
        self.emit_file_change(FileChangeType::Delete, path);
        Ok(())
    }

    fn get_preview_url(&self, port: Option<u16>) -> Option<String> {
        let target_port = port.unwrap_or(DEFAULT_PREVIEW_PORT);
        let ports = self.ports.lock().ok()?;
        let mapping = ports.iter().find(|p| p.sandbox_port == target_port)?;
        if let Some(ref template) = self.inner.config.preview_url_template {
            Some(
                template
                    .replace("{hostPort}", &mapping.port.to_string())
                    .replace("{port}", &mapping.port.to_string())
                    .replace("{id}", &self.id),
            )
        } else {
            Some(format!("http://{}:{}", mapping.host, mapping.port))
        }
    }

    fn on_file_change(&self, callback: FileChangeCallback) {
        if let Ok(mut guard) = self.watchers.lock() {
            guard.push(callback);
        }
    }

    fn supports(&self, capability: SandboxCapability) -> bool {
        matches!(
            capability,
            SandboxCapability::Spawn
                | SandboxCapability::ReadFileBytes
                | SandboxCapability::WriteFileBytes
                | SandboxCapability::Hibernate
                | SandboxCapability::Resume
                | SandboxCapability::SetResources
                | SandboxCapability::ExportFiles
                | SandboxCapability::ImportFiles
        )
    }

    async fn spawn(
        &self,
        command: &str,
        opts: Option<SpawnOptions>,
    ) -> Result<Arc<dyn SpawnHandle>, SandboxError> {
        if command.trim().is_empty() || command.contains('\0') {
            return Err(SandboxError::InvalidConfiguration);
        }
        let opts = opts.unwrap_or_default();
        let tty = opts.pty.is_some();
        let mut payload = Map::new();
        payload.insert("AttachStdin".to_owned(), Value::Bool(true));
        payload.insert("AttachStdout".to_owned(), Value::Bool(true));
        payload.insert("AttachStderr".to_owned(), Value::Bool(true));
        payload.insert("Tty".to_owned(), Value::Bool(tty));
        payload.insert("Cmd".to_owned(), json_value!(["/bin/sh", "-c", command]));
        if let Some(ref cwd) = opts.exec.cwd
            && !cwd.trim().is_empty()
        {
            payload.insert("WorkingDir".to_owned(), Value::String(cwd.clone()));
        }
        if let Some(ref env) = opts.exec.env
            && !env.is_empty()
        {
            let entries: Vec<String> = env.iter().map(|(k, v)| format!("{k}={v}")).collect();
            payload.insert("Env".to_owned(), json_value!(entries));
        }

        let resp = self
            .inner
            .docker
            .request_raw(
                Method::POST,
                &["containers", &self.id, "exec"],
                &[],
                Some(&Value::Object(payload)),
                &[],
                None,
            )
            .await?;
        let created: ExecCreateResponse = json(accepted(resp)?).await?;
        if created.id.is_empty() {
            return Err(SandboxError::Transport(HttpError::InvalidResponse));
        }

        let (stream, trailing) = self
            .inner
            .docker
            .hijack_exec_start(&created.id, tty)
            .await?;
        let (mut reader, mut writer) = stream.into_split();

        if let Some(size) = opts.pty {
            let h = size.rows.to_string();
            let w = size.cols.to_string();
            let _ = self
                .inner
                .docker
                .mutate(
                    Method::POST,
                    &["exec", &created.id, "resize"],
                    &[("h", &h), ("w", &w)],
                    None,
                )
                .await;
        }

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let stdout_cbs: Arc<StdMutex<Vec<OutputCallback>>> = Arc::new(StdMutex::new(Vec::new()));
        let stderr_cbs: Arc<StdMutex<Vec<OutputCallback>>> = Arc::new(StdMutex::new(Vec::new()));
        let close_cbs: Arc<StdMutex<Vec<CloseCallback>>> = Arc::new(StdMutex::new(Vec::new()));
        let exit_code_state: Arc<StdMutex<Option<i32>>> = Arc::new(StdMutex::new(None));
        let killed = Arc::new(AtomicBool::new(false));

        let writer_killed = Arc::clone(&killed);
        tokio::spawn(async move {
            while let Some(bytes) = stdin_rx.recv().await {
                if writer_killed.load(Ordering::SeqCst) {
                    break;
                }
                if writer.write_all(&bytes).await.is_err() {
                    break;
                }
                let _ = writer.flush().await;
            }
            let _ = writer.shutdown().await;
        });

        let reader_inner = Arc::clone(&self.inner);
        let reader_exec_id = created.id.clone();
        let reader_stdout = Arc::clone(&stdout_cbs);
        let reader_stderr = Arc::clone(&stderr_cbs);
        let reader_close = Arc::clone(&close_cbs);
        let reader_exit = Arc::clone(&exit_code_state);
        tokio::spawn(async move {
            let mut mux_buf = trailing;
            let mut chunk = [0u8; 4096];
            loop {
                if !mux_buf.is_empty() {
                    if tty {
                        let text = String::from_utf8_lossy(&mux_buf).into_owned();
                        mux_buf.clear();
                        dispatch_output(&reader_stdout, &text);
                    } else {
                        drain_mux_frames(&mut mux_buf, &reader_stdout, &reader_stderr);
                    }
                }
                match reader.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => mux_buf.extend_from_slice(&chunk[..n]),
                }
            }
            if !mux_buf.is_empty() {
                let text = String::from_utf8_lossy(&mux_buf).into_owned();
                dispatch_output(&reader_stdout, &text);
            }
            let code = match reader_inner
                .docker
                .fetch::<ExecInspectResponse>(&["exec", &reader_exec_id, "json"], &[])
                .await
            {
                Ok(Some(info)) => info.exit_code.unwrap_or(0),
                _ => 0,
            };
            if let Ok(mut guard) = reader_exit.lock() {
                *guard = Some(code);
            }
            let callbacks = reader_close
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_default();
            for cb in callbacks {
                cb(code);
            }
        });

        Ok(Arc::new(DockerSpawnHandle {
            inner: Arc::clone(&self.inner),
            exec_id: created.id,
            stdin_tx,
            stdout_cbs,
            stderr_cbs,
            close_cbs,
            exit_code: exit_code_state,
            killed,
        }))
    }

    async fn hibernate(&self) -> Result<HibernationOutcome, SandboxError> {
        match self.inner.config.hibernation_mode {
            HibernationMode::StopOnly => {
                self.stop().await?;
                return Ok(HibernationOutcome {
                    processes_preserved: false,
                    mechanism: "stop".to_owned(),
                    detail: Some("Container stopped (hibernation mode stop-only).".to_owned()),
                });
            }
            HibernationMode::Auto | HibernationMode::CheckpointOnly => {}
        }

        let payload = json_value!({
            "CheckpointID": HIBERNATE_CHECKPOINT_ID,
            "Exit": true
        });
        let resp = self
            .inner
            .docker
            .request_raw(
                Method::POST,
                &["containers", &self.id, "checkpoints"],
                &[],
                Some(&payload),
                &[],
                None,
            )
            .await?;
        if resp.status().is_success() {
            self.set_status(Status::Sleeping);
            return Ok(HibernationOutcome {
                processes_preserved: true,
                mechanism: "checkpoint".to_owned(),
                detail: None,
            });
        }
        if self.inner.config.hibernation_mode == HibernationMode::CheckpointOnly {
            return Err(SandboxError::Transport(HttpError::Rejected(
                resp.status().as_u16(),
            )));
        }
        self.stop().await?;
        Ok(HibernationOutcome {
            processes_preserved: false,
            mechanism: "stop".to_owned(),
            detail: Some(format!(
                "CRIU checkpoint unavailable (HTTP {}); fell back to container stop.",
                resp.status().as_u16()
            )),
        })
    }

    async fn resume(&self) -> Result<(), SandboxError> {
        let checkpoints: Option<Vec<CheckpointEntry>> = self
            .inner
            .docker
            .fetch(&["containers", &self.id, "checkpoints"], &[])
            .await
            .ok()
            .flatten();
        let has_checkpoint = checkpoints
            .unwrap_or_default()
            .into_iter()
            .any(|cp| cp.name == HIBERNATE_CHECKPOINT_ID);
        if has_checkpoint {
            self.inner
                .docker
                .mutate(
                    Method::POST,
                    &["containers", &self.id, "start"],
                    &[("checkpoint", HIBERNATE_CHECKPOINT_ID)],
                    None,
                )
                .await?;
            let _ = self
                .inner
                .docker
                .request_raw(
                    Method::DELETE,
                    &[
                        "containers",
                        &self.id,
                        "checkpoints",
                        HIBERNATE_CHECKPOINT_ID,
                    ],
                    &[],
                    None,
                    &[],
                    None,
                )
                .await;
            self.set_status(Status::Running);
            self.refresh_ports().await;
            return Ok(());
        }
        self.start().await
    }

    async fn set_resources(&self, resources: SandboxResourcesPatch) -> Result<(), SandboxError> {
        if resources.disk_mb.is_some() || resources.cpu_kind.is_some() {
            return Err(SandboxError::Unsupported);
        }
        let mut update = Map::new();
        if let Some(cpu) = resources.cpu {
            if !cpu.is_finite() || cpu <= 0.0 {
                return Err(SandboxError::InvalidConfiguration);
            }
            update.insert(
                "NanoCPUs".to_owned(),
                json_value!((cpu * 1_000_000_000.0).round() as u64),
            );
        }
        if let Some(memory_mb) = resources.memory_mb {
            let memory_bytes = memory_mb.saturating_mul(1024 * 1024);
            update.insert("Memory".to_owned(), json_value!(memory_bytes));
            update.insert(
                "MemorySwap".to_owned(),
                json_value!(memory_bytes.saturating_mul(2)),
            );
        }
        if let Some(pids) = resources.pids_limit {
            update.insert("PidsLimit".to_owned(), json_value!(pids));
        }
        if update.is_empty() {
            return Ok(());
        }
        self.inner
            .docker
            .mutate(
                Method::POST,
                &["containers", &self.id, "update"],
                &[],
                Some(&Value::Object(update)),
            )
            .await
    }

    async fn export_files(
        &self,
        opts: &SandboxArchiveExportOptions,
    ) -> Result<Vec<u8>, SandboxError> {
        let limit = opts
            .max_archive_bytes
            .unwrap_or(opts.max_bytes)
            .min(MAX_ARCHIVE_BYTES as u64) as usize;
        let timeout = Duration::from_millis(opts.timeout_ms.max(1));
        let response = self
            .inner
            .docker
            .request_raw(
                Method::GET,
                &["containers", &self.id, "archive"],
                &[("path", "/workspace")],
                None,
                &[],
                Some(timeout),
            )
            .await?;
        Ok(body_with_limit(accepted(response)?, limit).await?)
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
        validate_posix_tar_archive(archive, opts.max_bytes)?;

        let timeout = Duration::from_millis(opts.timeout_ms.max(1));
        let response = self
            .inner
            .docker
            .request_bytes(
                Method::PUT,
                &["containers", &self.id, "archive"],
                &[("path", "/workspace")],
                "application/x-tar",
                archive.to_vec(),
                Some(timeout),
            )
            .await?;
        accepted(response)?;

        let chown = self
            .exec_with_user(
                "chown -R --reference=/workspace /workspace 2>/dev/null || true",
                Some(ExecOptions {
                    timeout: Some(opts.timeout_ms.max(1)),
                    ..ExecOptions::default()
                }),
                Some("0"),
            )
            .await?;
        if chown.exit_code != 0 {
            return Err(SandboxError::ExecutionFailed(format!(
                "import_files chown failed: {}",
                chown.stderr.trim()
            )));
        }

        if let Some(ref hook) = opts.after_extract
            && !hook.trim().is_empty()
        {
            let hook_res = self
                .exec(
                    hook,
                    Some(ExecOptions {
                        timeout: Some(opts.timeout_ms.max(1)),
                        ..ExecOptions::default()
                    }),
                )
                .await?;
            if hook_res.exit_code != 0 {
                return Err(SandboxError::ExecutionFailed(format!(
                    "import_files after_extract exited with {}: {}",
                    hook_res.exit_code,
                    hook_res.stderr.trim()
                )));
            }
        }
        Ok(())
    }

    async fn apply_network(&self, _allow_out: &[String]) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn keep_alive(&self, _timeout: Duration) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }
}

/// Read-only projection of a [`DockerSandbox`] that permits inspection and reads
/// while refusing all mutating lifecycle, filesystem, and resource operations.
pub struct DockerReadOnlySandbox {
    inner: Arc<DockerSandbox>,
}

#[async_trait]
impl Sandbox for DockerReadOnlySandbox {
    fn id(&self) -> &str {
        self.inner.id()
    }

    fn status(&self) -> Status {
        self.inner.status()
    }

    fn preview_url(&self) -> Option<String> {
        self.inner.preview_url()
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
        self.inner.read_file(path).await
    }

    async fn read_file_bytes(&self, path: &str) -> Result<Vec<u8>, SandboxError> {
        self.inner.read_file_bytes(path).await
    }

    async fn write_file(&self, _path: &str, _content: &str) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn write_file_bytes(&self, _path: &str, _content: &[u8]) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    async fn read_dir(&self, path: &str) -> Result<Vec<DirEntry>, SandboxError> {
        self.inner.read_dir(path).await
    }

    async fn delete_file(&self, _path: &str) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }

    fn get_preview_url(&self, port: Option<u16>) -> Option<String> {
        self.inner.get_preview_url(port)
    }

    fn on_file_change(&self, _callback: FileChangeCallback) {}

    fn supports(&self, capability: SandboxCapability) -> bool {
        matches!(
            capability,
            SandboxCapability::ReadFileBytes | SandboxCapability::ExportFiles
        )
    }

    async fn export_files(
        &self,
        opts: &SandboxArchiveExportOptions,
    ) -> Result<Vec<u8>, SandboxError> {
        self.inner.export_files(opts).await
    }
}

struct DockerSpawnHandle {
    inner: Arc<ProviderInner>,
    exec_id: String,
    stdin_tx: mpsc::UnboundedSender<Vec<u8>>,
    stdout_cbs: Arc<StdMutex<Vec<OutputCallback>>>,
    stderr_cbs: Arc<StdMutex<Vec<OutputCallback>>>,
    close_cbs: Arc<StdMutex<Vec<CloseCallback>>>,
    exit_code: Arc<StdMutex<Option<i32>>>,
    killed: Arc<AtomicBool>,
}

impl SpawnHandle for DockerSpawnHandle {
    fn write(&self, data: &str) -> Result<(), SandboxError> {
        if self.killed.load(Ordering::SeqCst) {
            return Err(SandboxError::Io("spawned process is closed".into()));
        }
        self.stdin_tx
            .send(data.as_bytes().to_vec())
            .map_err(|_| SandboxError::Io("spawned process stdin closed".into()))
    }

    fn on_stdout(&self, callback: OutputCallback) {
        if let Ok(mut guard) = self.stdout_cbs.lock() {
            guard.push(callback);
        }
    }

    fn on_stderr(&self, callback: OutputCallback) {
        if let Ok(mut guard) = self.stderr_cbs.lock() {
            guard.push(callback);
        }
    }

    fn on_close(&self, callback: CloseCallback) {
        let already_closed = self.exit_code.lock().ok().and_then(|guard| *guard);
        if let Some(code) = already_closed {
            callback(code);
            return;
        }
        if let Ok(mut guard) = self.close_cbs.lock() {
            guard.push(callback);
        }
    }

    fn kill(&self) -> Result<(), SandboxError> {
        let _ = self.stdin_tx.send(vec![0x03]);
        self.killed.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn resize(&self, size: PtySize) -> Result<(), SandboxError> {
        if size.cols == 0 || size.rows == 0 {
            return Err(SandboxError::InvalidConfiguration);
        }
        let inner = Arc::clone(&self.inner);
        let exec_id = self.exec_id.clone();
        let h = size.rows.to_string();
        let w = size.cols.to_string();
        tokio::spawn(async move {
            let _ = inner
                .docker
                .mutate(
                    Method::POST,
                    &["exec", &exec_id, "resize"],
                    &[("h", &h), ("w", &w)],
                    None,
                )
                .await;
        });
        Ok(())
    }
}

fn dispatch_output(cbs: &StdMutex<Vec<OutputCallback>>, text: &str) {
    if text.is_empty() {
        return;
    }
    let callbacks = cbs.lock().map(|g| g.clone()).unwrap_or_default();
    for cb in callbacks {
        cb(text);
    }
}

fn drain_mux_frames(
    buf: &mut Vec<u8>,
    stdout_cbs: &StdMutex<Vec<OutputCallback>>,
    stderr_cbs: &StdMutex<Vec<OutputCallback>>,
) {
    let mut consumed = 0usize;
    while buf.len().saturating_sub(consumed) >= 8 {
        let stream_type = buf[consumed];
        let pad_zero = buf[consumed + 1] == 0 && buf[consumed + 2] == 0 && buf[consumed + 3] == 0;
        let len = u32::from_be_bytes([
            buf[consumed + 4],
            buf[consumed + 5],
            buf[consumed + 6],
            buf[consumed + 7],
        ]) as usize;
        if !matches!(stream_type, 0..=3) || !pad_zero {
            let raw = String::from_utf8_lossy(&buf[consumed..]).into_owned();
            dispatch_output(stdout_cbs, &raw);
            buf.clear();
            return;
        }
        if buf.len().saturating_sub(consumed) < 8 + len {
            break;
        }
        let text = String::from_utf8_lossy(&buf[consumed + 8..consumed + 8 + len]).into_owned();
        if stream_type == 2 {
            dispatch_output(stderr_cbs, &text);
        } else {
            dispatch_output(stdout_cbs, &text);
        }
        consumed += 8 + len;
    }
    if consumed > 0 {
        buf.drain(..consumed);
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn check_ndjson_stream(bytes: &[u8]) -> Result<(), SandboxError> {
    for line in bytes
        .split(|b| *b == b'\n')
        .map(std::str::from_utf8)
        .filter_map(Result::ok)
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let value: Value = serde_json::from_str(line)
            .map_err(|_| SandboxError::Transport(HttpError::InvalidResponse))?;
        if let Some(msg) = value.get("error").and_then(Value::as_str) {
            return Err(SandboxError::ExecutionFailed(msg.to_owned()));
        }
        if let Some(detail) = value.get("errorDetail").and_then(Value::as_object) {
            let msg = detail
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("registry transfer failed");
            return Err(SandboxError::ExecutionFailed(msg.to_owned()));
        }
    }
    Ok(())
}

/// Validate a POSIX tar archive before sending it to Docker's archive import endpoint.
///
/// Rejects absolute paths, `..` traversal segments, symlink/hardlink entries targeting
/// outside the archive root, and archives whose declared payload exceeds `max_bytes`.
pub fn validate_posix_tar_archive(archive: &[u8], max_bytes: u64) -> Result<(), SandboxError> {
    if archive.is_empty() {
        return Ok(());
    }
    let mut offset = 0usize;
    let mut total_extracted = 0u64;
    while offset + 512 <= archive.len() {
        let header = &archive[offset..offset + 512];
        if header.iter().all(|&b| b == 0) {
            break;
        }
        let name_end = header[..100].iter().position(|&b| b == 0).unwrap_or(100);
        let name = std::str::from_utf8(&header[..name_end])
            .map_err(|_| SandboxError::InvalidConfiguration)?;
        let prefix_end = header[345..500].iter().position(|&b| b == 0).unwrap_or(155);
        let prefix = std::str::from_utf8(&header[345..345 + prefix_end])
            .map_err(|_| SandboxError::InvalidConfiguration)?;
        let full_path = if prefix.is_empty() {
            name.to_owned()
        } else {
            format!("{prefix}/{name}")
        };
        if full_path.starts_with('/')
            || full_path.split('/').any(|seg| seg == "..")
            || full_path.contains('\0')
        {
            return Err(SandboxError::InvalidConfiguration);
        }
        let typeflag = header[156];
        if matches!(typeflag, b'1' | b'2') {
            let link_end = header[157..257].iter().position(|&b| b == 0).unwrap_or(100);
            let target = std::str::from_utf8(&header[157..157 + link_end])
                .map_err(|_| SandboxError::InvalidConfiguration)?;
            if target.starts_with('/') || target.split('/').any(|seg| seg == "..") {
                return Err(SandboxError::InvalidConfiguration);
            }
        }
        let size_raw = std::str::from_utf8(&header[124..136])
            .map_err(|_| SandboxError::InvalidConfiguration)?
            .trim_matches(|c: char| c == '\0' || c.is_ascii_whitespace());
        let size = if size_raw.is_empty() {
            0
        } else {
            u64::from_str_radix(size_raw, 8).map_err(|_| SandboxError::InvalidConfiguration)?
        };
        total_extracted = total_extracted
            .checked_add(size)
            .ok_or(SandboxError::InvalidConfiguration)?;
        if total_extracted > max_bytes {
            return Err(SandboxError::InvalidConfiguration);
        }
        let padded = (size as usize).div_ceil(512).saturating_mul(512);
        offset = offset
            .checked_add(512)
            .and_then(|o| o.checked_add(padded))
            .ok_or(SandboxError::InvalidConfiguration)?;
    }
    Ok(())
}

fn validate_api_version(version: &str) -> bool {
    let Some((major, minor)) = version.strip_prefix('v').and_then(|v| v.split_once('.')) else {
        return false;
    };
    major.parse::<u16>().is_ok() && minor.parse::<u16>().is_ok()
}

fn validate_identifier(id: &str) -> Result<(), SandboxError> {
    if id.is_empty()
        || id.len() > 128
        || !id.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(SandboxError::InvalidConfiguration);
    }
    Ok(())
}

fn validate_guest_path(path: &str, allow_root: bool) -> Result<(), SandboxError> {
    if path.is_empty()
        || path.len() > 2048
        || path.contains('\0')
        || path.contains('\r')
        || path.contains('\n')
        || (!allow_root && path == "/")
        || path.split('/').any(|seg| seg == "..")
    {
        return Err(SandboxError::InvalidConfiguration);
    }
    Ok(())
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn read_linux_available_memory() -> Option<u64> {
    let content = std::fs::read_to_string("/proc/meminfo").ok()?;
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix("MemAvailable:") {
            let kb = rest.split_whitespace().next()?.parse::<u64>().ok()?;
            return Some(kb.saturating_mul(1024));
        }
    }
    None
}

fn read_root_fs_headroom() -> (Option<u64>, Option<u64>) {
    let disk_bytes = std::process::Command::new("df")
        .args(["-B1", "-P", "/"])
        .output()
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| String::from_utf8(out.stdout).ok())
        .and_then(|text| {
            text.lines()
                .nth(1)?
                .split_whitespace()
                .nth(3)?
                .parse::<u64>()
                .ok()
        });
    let inodes = std::process::Command::new("df")
        .args(["-i", "-P", "/"])
        .output()
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| String::from_utf8(out.stdout).ok())
        .and_then(|text| {
            text.lines()
                .nth(1)?
                .split_whitespace()
                .nth(3)?
                .parse::<u64>()
                .ok()
        });
    (disk_bytes, inodes)
}

fn extract_ports(network: &NetworkSettings, fallback_host: IpAddr) -> Vec<Port> {
    let mut ports = Vec::new();
    for (spec, bindings) in network.ports.as_ref().into_iter().flatten() {
        let Some((port_str, _proto)) = spec.split_once('/') else {
            continue;
        };
        let Ok(sandbox_port) = port_str.parse::<u16>() else {
            continue;
        };
        if sandbox_port == 0 {
            continue;
        }
        for binding in bindings.iter().flatten() {
            let Ok(host_port) = binding.host_port.parse::<u16>() else {
                continue;
            };
            if host_port == 0 {
                continue;
            }
            let host = match binding.host_ip.parse::<IpAddr>() {
                Ok(ip) if !ip.is_unspecified() => ip,
                _ => fallback_host,
            };
            ports.push(Port {
                sandbox_port,
                host: host.to_string(),
                port: host_port,
            });
        }
    }
    ports
}

fn map_container_status(state: &ContainerState) -> Status {
    if state.paused {
        Status::Sleeping
    } else if state.running {
        Status::Running
    } else if state.status.as_deref() == Some("created") {
        Status::Creating
    } else {
        Status::Stopped
    }
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let mut vals = Vec::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        let v = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => 64,
            _ => return None,
        };
        vals.push(v);
    }
    if vals.len() % 4 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(vals.len() / 4 * 3);
    for chunk in vals.chunks_exact(4) {
        if chunk[0] == 64 || chunk[1] == 64 {
            return None;
        }
        let n0 = (chunk[0] as u32) << 18 | (chunk[1] as u32) << 12;
        out.push(((n0 >> 16) & 0xff) as u8);
        if chunk[2] != 64 {
            let n1 = n0 | ((chunk[2] as u32) << 6);
            out.push(((n1 >> 8) & 0xff) as u8);
            if chunk[3] != 64 {
                let n2 = n1 | (chunk[3] as u32);
                out.push((n2 & 0xff) as u8);
            }
        }
    }
    Some(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct CreateContainerResponse {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ContainerSummary {
    id: String,
    image: Option<String>,
    #[serde(rename = "ImageID")]
    image_id: Option<String>,
    labels: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ContainerInspect {
    id: String,
    created: Option<String>,
    image: Option<String>,
    #[serde(default)]
    config: ContainerConfigWire,
    #[serde(default)]
    state: ContainerState,
    #[serde(default)]
    mounts: Vec<Mount>,
    #[serde(default)]
    network_settings: NetworkSettings,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ContainerConfigWire {
    labels: Option<BTreeMap<String, String>>,
    image: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ContainerState {
    #[serde(default)]
    running: bool,
    #[serde(default)]
    paused: bool,
    status: Option<String>,
    started_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Mount {
    #[serde(rename = "Type")]
    kind: String,
    name: Option<String>,
    destination: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct NetworkSettings {
    ports: Option<BTreeMap<String, Option<Vec<PortBinding>>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct PortBinding {
    #[serde(default)]
    host_ip: String,
    #[serde(default)]
    host_port: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct VolumeListResponse {
    volumes: Option<Vec<DockerVolume>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct DockerVolume {
    name: String,
    created_at: Option<String>,
    usage_data: Option<VolumeUsageData>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct VolumeUsageData {
    size: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ExecCreateResponse {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ExecInspectResponse {
    #[serde(default)]
    running: bool,
    exit_code: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct CommitResponse {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ImageInspect {
    id: String,
    created: Option<String>,
    size: Option<u64>,
    config: Option<ImageConfigWire>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ImageConfigWire {
    labels: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ImageSummary {
    id: String,
    created: Option<i64>,
    size: Option<i64>,
    repo_tags: Option<Vec<String>>,
    labels: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "PascalCase")]
struct CheckpointEntry {
    name: String,
}
