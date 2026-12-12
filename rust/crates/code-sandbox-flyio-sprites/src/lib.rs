//! Fly Sprites control plane, WebSocket exec, filesystem, archive import, service reconciliation,
//! egress verification, and scoped inventory over the authenticated Sprites API.

mod exec;

use std::{
    collections::{BTreeMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use http::{HeaderValue, Method, StatusCode, header};
use molecule_api::{
    ai_agents::CancellationToken,
    code_sandbox::{
        Descriptor, DirEntry as CoreDirEntry, DirEntryType, EgressFilterState, EgressVerdict,
        ExecOptions, ExecResult, FileChangeCallback, ProductionHostingCapabilities,
        ProviderCapability, Query, Sandbox, SandboxCapability, SandboxConfig,
        SandboxDirectTransferOptions, SandboxError, SandboxInventory, SandboxProvider,
        SandboxResourcesPatch, Status,
    },
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, body, json, send};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json as json_value};
use url::Url;

pub use exec::{
    MAX_EXEC_OUTPUT_BYTES, STREAM_ID_EXIT, STREAM_ID_STDERR, STREAM_ID_STDIN, STREAM_ID_STDIN_EOF,
    STREAM_ID_STDOUT,
};

const MAX_PAGES: usize = 200;
const SPRITES_URL_SUFFIX: &str = ".sprites.app";
const WORKSPACE_PATH: &str = "/workspace";
const DEFAULT_IMPORT_MAX_BYTES: u64 = 256 * 1024 * 1024;
const EGRESS_PROBE_TIMEOUT_SECONDS: u64 = 8;
const EGRESS_POLICY_POLL_INTERVAL: Duration = Duration::from_secs(3);

/// Path inside a sprite where the `access(2)` cold-restore workaround preload lives.
pub const SPRITES_ACCESS_SHIM_PATH: &str = "/etc/mol/sprites-access-shim.cjs";

/// CommonJS preload written to [`SPRITES_ACCESS_SHIM_PATH`] and required via `NODE_OPTIONS`.
pub const SPRITES_ACCESS_SHIM_SOURCE: &str = r#"// Sprites access(2) EACCES workaround — REMOVE when Fly fixes cold-restore.
//
// Platform bug (docs/sprites-cold-restore-bug-report.md, molecule-workspace):
// after a sprite rehydrates from cold storage, access(2) returns EACCES for
// paths written before the sleep while stat/read/readdir all succeed. Node's
// fs.existsSync/fs.accessSync sit on access(2), so Vite's boot check (and any
// existsSync-gated tool) dies on every rehydrated sandbox. This preload falls
// back to stat(2) for existence checks. Permission checks use the original
// access(2) decision.
'use strict'
const fs = require('fs')

const origAccessSync = fs.accessSync
const origAccess = fs.access
const origPromisesAccess = fs.promises.access
const origExistsSync = fs.existsSync

const isBuggedEacces = (err) => !!err && err.code === 'EACCES'
const isExistenceCheck = (mode) => mode == null || mode === fs.constants.F_OK

fs.accessSync = function accessSync(path, mode) {
  try {
    return origAccessSync.call(fs, path, mode)
  } catch (err) {
    if (!isBuggedEacces(err) || !isExistenceCheck(mode)) throw err
    fs.statSync(path) // throws (e.g. ENOENT) when the path is genuinely absent
    return undefined
  }
}

fs.access = function access(path, mode, callback) {
  if (typeof mode === 'function') {
    callback = mode
    mode = undefined
  }
  origAccess.call(fs, path, mode, (err) => {
    if (!isBuggedEacces(err) || !isExistenceCheck(mode)) return callback(err)
    fs.stat(path, (statErr) => callback(statErr ? err : null))
  })
}

fs.promises.access = async function access(path, mode) {
  try {
    return await origPromisesAccess.call(fs.promises, path, mode)
  } catch (err) {
    if (!isBuggedEacces(err) || !isExistenceCheck(mode)) throw err
    await fs.promises.stat(path) // rethrows when genuinely absent
    return undefined
  }
}

fs.existsSync = function existsSync(path) {
  // existsSync swallows the bugged EACCES into a plain false — double-check
  // with stat before agreeing that the path is missing.
  if (origExistsSync.call(fs, path)) return true
  try {
    fs.statSync(path)
    return true
  } catch {
    return false
  }
}
"#;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UrlAuth {
    #[default]
    Public,
    Sprite,
}

impl UrlAuth {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Sprite => "sprite",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct PolicyRule {
    pub domain: String,
    pub action: String,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub endpoint: String,
    pub prefix: String,
    pub timeout: Duration,
    pub url_auth: UrlAuth,
    pub default_network_rules: Vec<PolicyRule>,
    pub extra_vite_allowed_hosts: Vec<String>,
    pub egress_propagation: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            endpoint: "https://api.sprites.dev".into(),
            prefix: "mol-".into(),
            timeout: Duration::from_secs(30),
            url_auth: UrlAuth::Public,
            default_network_rules: Vec::new(),
            extra_vite_allowed_hosts: Vec::new(),
            egress_propagation: Duration::from_secs(30),
        }
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct SandboxResources {
    pub cpu: Option<u32>,
    pub memory_mb: Option<u32>,
    pub disk_mb: Option<u32>,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct CreateSandboxConfig {
    pub project_id: String,
    pub template_id: Option<String>,
    pub env: BTreeMap<String, String>,
    pub resources: Option<SandboxResources>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DirEntryKind {
    File,
    Directory,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct DirEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: DirEntryKind,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ServiceSpec {
    pub name: String,
    pub cmd: String,
    pub args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(
        rename = "http_port",
        alias = "httpPort",
        skip_serializing_if = "Option::is_none"
    )]
    pub http_port: Option<u16>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct SpriteService {
    pub cmd: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub dir: Option<String>,
    #[serde(default)]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(rename = "http_port", alias = "httpPort", default)]
    pub http_port: Option<u16>,
}

struct SpritesInner {
    client: ServiceClient,
    endpoint: Url,
    authorization: HeaderValue,
    timeout: Duration,
    prefix: String,
    url_auth: UrlAuth,
    default_network_rules: Vec<PolicyRule>,
    extra_vite_allowed_hosts: Vec<String>,
    egress_propagation: Duration,
}

#[derive(Clone)]
pub struct Sprites {
    inner: Arc<SpritesInner>,
}

impl Sprites {
    pub fn new(token: &SecretValue, config: Config) -> Result<Self, SandboxError> {
        if token.expose().is_empty() {
            return Err(SandboxError::MissingCredential);
        }
        let base = Url::parse(&config.endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&base) || !valid_prefix(&config.prefix) || config.timeout.is_zero() {
            return Err(SandboxError::InvalidConfiguration);
        }
        let bearer = format!("Bearer {}", token.expose());
        let mut authorization =
            HeaderValue::from_str(&bearer).map_err(|_| HttpError::InvalidConfiguration)?;
        authorization.set_sensitive(true);
        let client = ServiceClient::new(
            base.as_str(),
            Some((header::AUTHORIZATION, bearer)),
            config.timeout,
        )?;
        Ok(Self {
            inner: Arc::new(SpritesInner {
                client,
                endpoint: base,
                authorization,
                timeout: config.timeout,
                prefix: config.prefix,
                url_auth: config.url_auth,
                default_network_rules: config.default_network_rules,
                extra_vite_allowed_hosts: config.extra_vite_allowed_hosts,
                egress_propagation: config.egress_propagation,
            }),
        })
    }

    pub fn from_env(mut config: Config) -> Result<Self, SandboxError> {
        let token = std::env::var("SPRITE_TOKEN")
            .ok()
            .filter(|value| !value.is_empty())
            .ok_or(SandboxError::MissingCredential)?;
        if config.endpoint == "https://api.sprites.dev"
            && let Ok(endpoint) = std::env::var("SPRITES_API_URL")
            && !endpoint.is_empty()
        {
            config.endpoint = endpoint;
        }
        Self::new(&SecretValue::new(token), config)
    }

    fn owned(&self, name: &str) -> bool {
        self.inner.owned(name)
    }

    /// Create (or adopt on 409 collision) a sprite for `config.project_id`, writing platform env/shim and network policy.
    pub async fn create<'a>(
        &'a self,
        config: &CreateSandboxConfig,
    ) -> Result<SpriteSandbox<'a>, SandboxError> {
        let owned = self.inner.create_owned(config).await?;
        Ok(SpriteSandbox {
            provider: self,
            id: owned.id,
            status: owned.status,
            preview_url: owned.preview_url,
        })
    }

    /// Look up one owned sprite by name; returns `Ok(None)` on 404.
    pub async fn get<'a>(&'a self, id: &str) -> Result<Option<SpriteSandbox<'a>>, SandboxError> {
        let Some(owned) = self.inner.get_owned(id).await? else {
            return Ok(None);
        };
        Ok(Some(SpriteSandbox {
            provider: self,
            id: owned.id,
            status: owned.status,
            preview_url: owned.preview_url,
        }))
    }

    /// List all owned sprites across paginated `/v1/sprites` pages.
    pub async fn list<'a>(&'a self) -> Result<Vec<SpriteSandbox<'a>>, SandboxError> {
        let sprites = self.inner.list_raw().await?;
        Ok(sprites
            .into_iter()
            .map(|sprite| SpriteSandbox {
                provider: self,
                id: sprite.name,
                status: map_sprite_status(sprite.status.as_deref()),
                preview_url: sprite.url.unwrap_or_default(),
            })
            .collect())
    }

    /// Destroy an owned sprite; 404 is treated as success (reconciled).
    pub async fn destroy(&self, id: &str) -> Result<(), SandboxError> {
        self.inner.destroy_id(id).await
    }

    /// Observes whether sprite egress is filtered by booting a throwaway sprite, applying
    /// `default_network_rules`, running two-sided in-sprite curl probes, and reaping the sprite.
    pub async fn verify_egress(&self) -> Result<EgressVerdict, SandboxError> {
        let probe_name = match sprite_name_for(
            &self.inner.prefix,
            &format!("egress-probe-{}", next_nonce()),
        ) {
            Ok(name) => name,
            Err(err) => return Ok(probe_could_not_run(err)),
        };

        let create_payload = json_value!({
            "name": probe_name,
            "url_settings": { "auth": UrlAuth::Sprite.as_str() },
            "wait_for_capacity": true,
        });
        let created = async {
            let response = send(
                self.inner
                    .client
                    .request(Method::POST, &["v1", "sprites"])?
                    .json(&create_payload),
            )
            .await?;
            let sprite: Sprite = json(accepted(response)?).await?;
            Ok::<OwnedSpriteSandbox, SandboxError>(OwnedSpriteSandbox {
                inner: Arc::clone(&self.inner),
                id: probe_name.clone(),
                status: map_sprite_status(sprite.status.as_deref().or(Some("running"))),
                preview_url: sprite.url.unwrap_or_default(),
            })
        }
        .await;

        let probe_sandbox = match created {
            Ok(sandbox) => sandbox,
            Err(err) => return Ok(probe_could_not_run(err)),
        };

        let probe_result: Result<EgressVerdict, SandboxError> = async {
            if !self.inner.default_network_rules.is_empty() {
                probe_sandbox
                    .update_network_policy(&self.inner.default_network_rules)
                    .await?;
            }
            let allow_domain = self
                .inner
                .default_network_rules
                .iter()
                .find(|rule| {
                    rule.action.eq_ignore_ascii_case("allow")
                        && valid_probe_host(rule.domain.trim())
                })
                .or_else(|| {
                    self.inner.default_network_rules.iter().find(|rule| {
                        rule.action.eq_ignore_ascii_case("allow") && !rule.domain.trim().is_empty()
                    })
                })
                .map(|rule| rule.domain.trim());

            let canary = "example.com";
            let mut canary_reachable = probe_egress_host(&probe_sandbox, canary).await?;
            if allow_domain.is_some()
                && canary_reachable
                && !self.inner.egress_propagation.is_zero()
            {
                let deadline = tokio::time::Instant::now() + self.inner.egress_propagation;
                let poll_interval = EGRESS_POLICY_POLL_INTERVAL
                    .min(self.inner.egress_propagation / 4)
                    .max(Duration::from_millis(10));
                while canary_reachable {
                    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    tokio::time::sleep(poll_interval.min(remaining)).await;
                    canary_reachable = probe_egress_host(&probe_sandbox, canary).await?;
                }
            }

            let Some(domain) = allow_domain else {
                return Ok(classify_egress_verdict(None, false, canary_reachable));
            };
            let allowed_reachable = probe_egress_host(&probe_sandbox, domain).await?;
            Ok(classify_egress_verdict(
                Some(domain),
                allowed_reachable,
                canary_reachable,
            ))
        }
        .await;

        let _ = self.inner.destroy_id(&probe_name).await;
        match probe_result {
            Ok(verdict) => Ok(verdict),
            Err(err) => Ok(probe_could_not_run(err)),
        }
    }
}

impl SpritesInner {
    fn owned(&self, name: &str) -> bool {
        name.starts_with(&self.prefix)
            && name.len() > self.prefix.len()
            && name.len() <= 63
            && name
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    }

    async fn create_owned(
        self: &Arc<Self>,
        config: &CreateSandboxConfig,
    ) -> Result<OwnedSpriteSandbox, SandboxError> {
        if config
            .template_id
            .as_deref()
            .is_some_and(|id| !id.is_empty())
        {
            return Err(SandboxError::InvalidConfiguration);
        }
        validate_env_names(&config.env)?;
        let name = sprite_name_for(&self.prefix, &config.project_id)?;

        let mut payload = Map::new();
        payload.insert("name".into(), Value::String(name.clone()));
        payload.insert(
            "url_settings".into(),
            json_value!({ "auth": self.url_auth.as_str() }),
        );
        payload.insert("wait_for_capacity".into(), Value::Bool(true));
        if !config.env.is_empty() {
            payload.insert(
                "environment".into(),
                serde_json::to_value(&config.env).map_err(|_| HttpError::InvalidRequest)?,
            );
        }
        if let Some(resources) = &config.resources {
            let mut spec = Map::new();
            if let Some(cpu) = resources.cpu {
                spec.insert("cpus".into(), Value::from(cpu));
            }
            if let Some(memory_mb) = resources.memory_mb {
                spec.insert("ram_mb".into(), Value::from(memory_mb));
            }
            if let Some(disk_mb) = resources.disk_mb {
                spec.insert(
                    "storage_gb".into(),
                    Value::from(disk_mb.div_ceil(1024).max(1)),
                );
            }
            if !spec.is_empty() {
                payload.insert("config".into(), Value::Object(spec));
            }
        }

        let response = send(
            self.client
                .request(Method::POST, &["v1", "sprites"])?
                .json(&payload),
        )
        .await?;

        let (sprite, adopted) = if response.status() == StatusCode::CONFLICT {
            let existing = send(
                self.client
                    .request(Method::GET, &["v1", "sprites", &name])?,
            )
            .await?;
            let sprite: Sprite = json(accepted(existing)?).await?;
            (sprite, true)
        } else {
            let sprite: Sprite = json(accepted(response)?).await?;
            (sprite, false)
        };

        let status = map_sprite_status(sprite.status.as_deref().or(Some("running")));
        let handle = OwnedSpriteSandbox {
            inner: Arc::clone(self),
            id: name.clone(),
            status,
            preview_url: sprite.url.unwrap_or_default(),
        };

        if let Err(error) = self.apply_creation_policies(&handle, &config.env).await {
            if !adopted {
                let _ = self.destroy_id(&name).await;
            }
            return Err(error);
        }

        Ok(handle)
    }

    async fn apply_creation_policies(
        &self,
        sandbox: &OwnedSpriteSandbox,
        env: &BTreeMap<String, String>,
    ) -> Result<(), SandboxError> {
        let mut vite_hosts = Vec::with_capacity(1 + self.extra_vite_allowed_hosts.len());
        vite_hosts.push(SPRITES_URL_SUFFIX);
        for host in &self.extra_vite_allowed_hosts {
            vite_hosts.push(host.as_str());
        }
        let shim_require = format!("--require {SPRITES_ACCESS_SHIM_PATH}");
        let caller_node_options = env
            .get("NODE_OPTIONS")
            .map(|value| value.trim())
            .unwrap_or("");
        let node_options = if caller_node_options.contains(SPRITES_ACCESS_SHIM_PATH) {
            caller_node_options.to_owned()
        } else if caller_node_options.is_empty() {
            shim_require
        } else {
            format!("{caller_node_options} {shim_require}")
        };
        let mut platform_env = env.clone();
        platform_env.insert("VITE_ALLOWED_HOSTS".into(), vite_hosts.join(","));
        platform_env.insert("NODE_OPTIONS".into(), node_options);
        let rendered_env = render_platform_env(&platform_env)?;

        sandbox
            .write_file_bytes_impl(
                SPRITES_ACCESS_SHIM_PATH,
                SPRITES_ACCESS_SHIM_SOURCE.as_bytes(),
            )
            .await?;
        sandbox
            .write_file_bytes_impl("/etc/mol/env", rendered_env.as_bytes())
            .await?;

        if !self.default_network_rules.is_empty() {
            sandbox
                .update_network_policy(&self.default_network_rules)
                .await?;
        }
        Ok(())
    }

    async fn get_owned(
        self: &Arc<Self>,
        id: &str,
    ) -> Result<Option<OwnedSpriteSandbox>, SandboxError> {
        if !self.owned(id) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let response = send(self.client.request(Method::GET, &["v1", "sprites", id])?).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let sprite: Sprite = json(accepted(response)?).await?;
        if sprite.name != id {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(Some(OwnedSpriteSandbox {
            inner: Arc::clone(self),
            id: sprite.name,
            status: map_sprite_status(sprite.status.as_deref()),
            preview_url: sprite.url.unwrap_or_default(),
        }))
    }

    async fn destroy_id(&self, id: &str) -> Result<(), SandboxError> {
        if !self.owned(id) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let response = send(
            self.client
                .request(Method::DELETE, &["v1", "sprites", id])?,
        )
        .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(());
        }
        accepted(response)?;
        Ok(())
    }

    async fn list_raw(&self) -> Result<Vec<Sprite>, SandboxError> {
        let mut next = None::<String>;
        let mut seen_cursors = HashSet::new();
        let mut seen_sprites = HashSet::new();
        let mut result = Vec::new();
        for _ in 0..MAX_PAGES {
            let mut request = self
                .client
                .request(Method::GET, &["v1", "sprites"])?
                .query(&[("max_results", "50"), ("prefix", &self.prefix)]);
            if let Some(cursor) = &next {
                request = request.query(&[("continuation_token", cursor)]);
            }
            let page: Page = json(accepted(send(request).await?)?).await?;
            for sprite in page.sprites {
                if !self.owned(&sprite.name) {
                    continue;
                }
                if !seen_sprites.insert(sprite.name.clone()) {
                    return Err(SandboxError::RepeatedPage);
                }
                result.push(sprite);
            }
            if !page.has_more {
                return Ok(result);
            }
            let cursor = page
                .next_continuation_token
                .filter(|cursor| !cursor.is_empty() && cursor.len() <= 4096)
                .ok_or(HttpError::InvalidResponse)?;
            if !seen_cursors.insert(cursor.clone()) {
                return Err(SandboxError::RepeatedPage);
            }
            next = Some(cursor);
        }
        Err(SandboxError::RepeatedPage)
    }
}

/// Owned `'static` handle to one Fly Sprite implementing [`Sandbox`].
pub struct OwnedSpriteSandbox {
    inner: Arc<SpritesInner>,
    pub id: String,
    pub status: Status,
    pub preview_url: String,
}

impl OwnedSpriteSandbox {
    async fn read_file_bytes_impl(&self, path: &str) -> Result<Vec<u8>, SandboxError> {
        let response = send(
            self.inner
                .client
                .request(Method::GET, &["v1", "sprites", &self.id, "fs", "read"])?
                .query(&[("workingDir", "/"), ("path", path)]),
        )
        .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SandboxError::NotFound);
        }
        Ok(body(accepted(response)?).await?)
    }

    async fn write_file_bytes_impl(&self, path: &str, content: &[u8]) -> Result<(), SandboxError> {
        let response = send(
            self.inner
                .client
                .request(Method::PUT, &["v1", "sprites", &self.id, "fs", "write"])?
                .query(&[
                    ("workingDir", "/"),
                    ("path", path),
                    ("mkdirParents", "true"),
                ])
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .body(content.to_vec()),
        )
        .await?;
        accepted(response)?;
        Ok(())
    }

    pub async fn update_network_policy(&self, rules: &[PolicyRule]) -> Result<(), SandboxError> {
        let response = send(
            self.inner
                .client
                .request(
                    Method::POST,
                    &["v1", "sprites", &self.id, "policy", "network"],
                )?
                .json(&json_value!({ "rules": rules })),
        )
        .await?;
        accepted(response)?;
        Ok(())
    }

    pub async fn get_network_policy(&self) -> Result<Vec<PolicyRule>, SandboxError> {
        #[derive(Deserialize)]
        struct PolicyResponse {
            #[serde(default)]
            rules: Vec<PolicyRule>,
        }
        let response = send(self.inner.client.request(
            Method::GET,
            &["v1", "sprites", &self.id, "policy", "network"],
        )?)
        .await?;
        let parsed: PolicyResponse = json(accepted(response)?).await?;
        Ok(parsed.rules)
    }

    async fn delete_file_impl(&self, path: &str) -> Result<(), SandboxError> {
        let response = send(
            self.inner
                .client
                .request(Method::DELETE, &["v1", "sprites", &self.id, "fs", "delete"])?
                .query(&[("workingDir", "/"), ("path", path)]),
        )
        .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SandboxError::NotFound);
        }
        accepted(response)?;
        Ok(())
    }

    async fn exec_impl(
        &self,
        command: &str,
        opts: Option<ExecOptions>,
        stdin: Option<&[u8]>,
    ) -> Result<ExecResult, SandboxError> {
        exec::run_ws_exec(
            &self.inner.endpoint,
            &self.inner.authorization,
            self.inner.timeout,
            &self.id,
            command,
            opts,
            stdin,
        )
        .await
    }

    /// Execute a shell command over WebSocket while streaming `stdin` bytes before stdin EOF.
    pub async fn exec_with_stdin(
        &self,
        command: &str,
        stdin: &[u8],
        opts: Option<ExecOptions>,
    ) -> Result<ExecResult, SandboxError> {
        self.exec_impl(command, opts, Some(stdin)).await
    }

    /// Upload a `.tar` or `.tar.gz` archive via the Filesystem API and extract it into
    /// `target_path` with `--no-same-owner --no-same-permissions`.
    pub async fn import_files_to_path(
        &self,
        target_path: &str,
        archive: &[u8],
        opts: &SandboxDirectTransferOptions,
    ) -> Result<(), SandboxError> {
        if opts.cancellation.is_cancelled() {
            return Err(SandboxError::Timeout);
        }
        if target_path.trim().is_empty()
            || target_path.contains('\0')
            || opts.timeout_ms == 0
            || opts
                .after_extract
                .as_deref()
                .is_some_and(|hook| hook.contains('\0'))
        {
            return Err(SandboxError::InvalidConfiguration);
        }
        let is_gzip =
            exec::validate_import_archive(archive, opts.max_bytes, opts.max_archive_bytes)?;
        let (ext, tar_flag) = if is_gzip {
            ("tar.gz", "-xzf")
        } else {
            ("tar", "-xf")
        };
        let tmp = format!("/tmp/mol-import-{}.{ext}", next_nonce());

        tokio::select! {
            biased;
            () = opts.cancellation.cancelled() => return Err(SandboxError::Timeout),
            result = self.write_file_bytes_impl(&tmp, archive) => result?,
        }

        let quoted_path = exec::shell_quote(target_path);
        let quoted_tmp = exec::shell_quote(&tmp);
        let mut cmd = format!(
            "mkdir -p {quoted_path} && tar {tar_flag} {quoted_tmp} -C {quoted_path} --no-same-owner --no-same-permissions && rm -f {quoted_tmp}"
        );
        if let Some(ref hook) = opts.after_extract
            && !hook.trim().is_empty()
        {
            cmd.push_str(" && (");
            cmd.push_str(hook);
            cmd.push(')');
        }

        let extract_result = tokio::select! {
            biased;
            () = opts.cancellation.cancelled() => Err(SandboxError::Timeout),
            result = self.exec_impl(
                &cmd,
                Some(ExecOptions {
                    cwd: None,
                    timeout: Some(opts.timeout_ms),
                    env: None,
                }),
                None,
            ) => result,
        };
        let _ = self.delete_file_impl(&tmp).await;
        let result = extract_result?;
        if result.exit_code != 0 {
            return Err(SandboxError::ExecutionFailed(format!(
                "Extracting the imported archive failed (exit {}): {}",
                result.exit_code,
                result.stderr.trim()
            )));
        }
        Ok(())
    }

    pub async fn ensure_service(&self, spec: &ServiceSpec) -> Result<(), SandboxError> {
        let borrowed = SpriteSandbox {
            provider: &Sprites {
                inner: Arc::clone(&self.inner),
            },
            id: self.id.clone(),
            status: self.status,
            preview_url: self.preview_url.clone(),
        };
        borrowed.ensure_service(spec).await
    }
}

#[async_trait]
impl Sandbox for OwnedSpriteSandbox {
    fn id(&self) -> &str {
        &self.id
    }

    fn status(&self) -> Status {
        self.status
    }

    fn preview_url(&self) -> Option<String> {
        (!self.preview_url.is_empty()).then(|| self.preview_url.clone())
    }

    async fn start(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn stop(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn sleep(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn wake(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn exec(
        &self,
        command: &str,
        opts: Option<ExecOptions>,
    ) -> Result<ExecResult, SandboxError> {
        self.exec_impl(command, opts, None).await
    }

    async fn read_file(&self, path: &str) -> Result<String, SandboxError> {
        let bytes = self.read_file_bytes_impl(path).await?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    async fn read_file_bytes(&self, path: &str) -> Result<Vec<u8>, SandboxError> {
        self.read_file_bytes_impl(path).await
    }

    async fn write_file(&self, path: &str, content: &str) -> Result<(), SandboxError> {
        self.write_file_bytes_impl(path, content.as_bytes()).await
    }

    async fn write_file_bytes(&self, path: &str, content: &[u8]) -> Result<(), SandboxError> {
        self.write_file_bytes_impl(path, content).await
    }

    async fn read_dir(&self, path: &str) -> Result<Vec<CoreDirEntry>, SandboxError> {
        let response = send(
            self.inner
                .client
                .request(Method::GET, &["v1", "sprites", &self.id, "fs", "list"])?
                .query(&[("workingDir", "/"), ("path", path)]),
        )
        .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SandboxError::NotFound);
        }
        let listing: FsListResponse = json(accepted(response)?).await?;
        Ok(listing
            .entries
            .into_iter()
            .map(|entry| CoreDirEntry {
                name: entry.name,
                entry_type: if entry.is_dir {
                    DirEntryType::Directory
                } else {
                    DirEntryType::File
                },
                size: entry.size,
                symlink_target: None,
            })
            .collect())
    }

    async fn delete_file(&self, path: &str) -> Result<(), SandboxError> {
        self.delete_file_impl(path).await
    }

    fn get_preview_url(&self, _port: Option<u16>) -> Option<String> {
        (!self.preview_url.is_empty()).then(|| self.preview_url.clone())
    }

    fn on_file_change(&self, _callback: FileChangeCallback) {}

    fn supports(&self, capability: SandboxCapability) -> bool {
        matches!(
            capability,
            SandboxCapability::ReadFileBytes
                | SandboxCapability::WriteFileBytes
                | SandboxCapability::SetResources
                | SandboxCapability::ImportFiles
                | SandboxCapability::ApplyNetwork
        )
    }

    async fn import_files(
        &self,
        archive: &[u8],
        opts: &SandboxDirectTransferOptions,
    ) -> Result<(), SandboxError> {
        self.import_files_to_path(WORKSPACE_PATH, archive, opts)
            .await
    }

    async fn set_resources(&self, resources: SandboxResourcesPatch) -> Result<(), SandboxError> {
        if resources.cpu.is_some()
            || resources.disk_mb.is_some()
            || resources.cpu_kind.is_some()
            || resources.pids_limit.is_some()
        {
            return Err(SandboxError::Unsupported);
        }
        if let Some(limit_mb) = resources.memory_mb {
            if limit_mb == 0 {
                return Err(SandboxError::InvalidConfiguration);
            }
            let response = send(
                self.inner
                    .client
                    .request(
                        Method::POST,
                        &["v1", "sprites", &self.id, "policy", "resources"],
                    )?
                    .json(&json_value!({ "memory": { "limit_mb": limit_mb } })),
            )
            .await?;
            accepted(response)?;
        }
        Ok(())
    }

    async fn apply_network(&self, allow_out: &[String]) -> Result<(), SandboxError> {
        if allow_out.is_empty() {
            return Ok(());
        }
        if allow_out.len() > 64 {
            return Err(SandboxError::InvalidConfiguration);
        }
        let mut seen = HashSet::new();
        let mut rules = Vec::with_capacity(allow_out.len());
        for raw in allow_out {
            let domain = raw.trim();
            if !valid_policy_domain(domain) {
                return Err(SandboxError::InvalidConfiguration);
            }
            if seen.insert(domain.to_owned()) {
                rules.push(PolicyRule {
                    domain: domain.to_owned(),
                    action: "allow".to_owned(),
                });
            }
        }
        self.update_network_policy(&rules).await
    }

    async fn keep_alive(&self, _timeout: Duration) -> Result<(), SandboxError> {
        Err(SandboxError::Unsupported)
    }
}

#[async_trait]
impl SandboxProvider for Sprites {
    fn name(&self) -> &str {
        "flyio-sprites"
    }

    fn hosting_capabilities(&self) -> Option<ProductionHostingCapabilities> {
        Some(ProductionHostingCapabilities {
            long_lived: true,
            routable: true,
        })
    }

    fn supports(&self, capability: ProviderCapability) -> bool {
        matches!(
            capability,
            ProviderCapability::Describe
                | ProviderCapability::Find
                | ProviderCapability::VerifyEgress
        )
    }

    async fn create(&self, config: SandboxConfig) -> Result<Arc<dyn Sandbox>, SandboxError> {
        let mut env = config.env.unwrap_or_default();
        if let Some(self_env) = config.self_delivered_env {
            env.extend(self_env);
        }
        let resources = config.resources.map(|r| SandboxResources {
            cpu: (r.cpu.is_finite() && r.cpu > 0.0).then(|| r.cpu.round().max(1.0) as u32),
            memory_mb: (r.memory_mb > 0).then(|| r.memory_mb.min(u64::from(u32::MAX)) as u32),
            disk_mb: (r.disk_mb > 0).then(|| r.disk_mb.min(u64::from(u32::MAX)) as u32),
        });
        let create_cfg = CreateSandboxConfig {
            project_id: config.project_id,
            template_id: config.template_id,
            env,
            resources,
        };
        Ok(Arc::new(self.inner.create_owned(&create_cfg).await?))
    }

    async fn get(&self, id: &str) -> Result<Option<Arc<dyn Sandbox>>, SandboxError> {
        Ok(self
            .inner
            .get_owned(id)
            .await?
            .map(|owned| Arc::new(owned) as Arc<dyn Sandbox>))
    }

    async fn list(&self, _user_id: &str) -> Result<Vec<Arc<dyn Sandbox>>, SandboxError> {
        let sprites = self.inner.list_raw().await?;
        Ok(sprites
            .into_iter()
            .map(|sprite| {
                Arc::new(OwnedSpriteSandbox {
                    inner: Arc::clone(&self.inner),
                    id: sprite.name,
                    status: map_sprite_status(sprite.status.as_deref()),
                    preview_url: sprite.url.unwrap_or_default(),
                }) as Arc<dyn Sandbox>
            })
            .collect())
    }

    async fn destroy(&self, id: &str) -> Result<(), SandboxError> {
        self.inner.destroy_id(id).await
    }

    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError> {
        SandboxInventory::describe(self, id).await
    }

    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        SandboxInventory::find(self, query).await
    }

    async fn verify_egress(&self) -> Result<EgressVerdict, SandboxError> {
        self.verify_egress().await
    }
}

fn next_nonce() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    format!("{millis:x}-{seq}")
}

fn valid_probe_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        && host.as_bytes()[0].is_ascii_alphanumeric()
        && host.as_bytes()[host.len() - 1].is_ascii_alphanumeric()
}

fn probe_could_not_run(err: SandboxError) -> EgressVerdict {
    EgressVerdict {
        state: EgressFilterState::Inconclusive,
        detail: format!("The Sprites egress probe could not run: {err}"),
        remediation: Some(
            "Check that SPRITE_TOKEN can create sprites and that the organization has capacity."
                .to_owned(),
        ),
    }
}

async fn probe_egress_host(sandbox: &OwnedSpriteSandbox, host: &str) -> Result<bool, SandboxError> {
    if !valid_probe_host(host) {
        return Err(SandboxError::InvalidConfiguration);
    }
    let cmd = format!(
        "curl -sI --max-time {EGRESS_PROBE_TIMEOUT_SECONDS} https://{host} > /dev/null && echo OK || echo BLOCKED"
    );
    let result = sandbox
        .exec(
            &cmd,
            Some(ExecOptions {
                cwd: None,
                timeout: Some((EGRESS_PROBE_TIMEOUT_SECONDS + 5) * 1000),
                env: None,
            }),
        )
        .await?;
    Ok(result.stdout.contains("OK"))
}

/// Classify two-sided Sprites egress probe outcomes into an [`EgressVerdict`].
pub fn classify_egress_verdict(
    allowed_domain: Option<&str>,
    allowed_reachable: bool,
    canary_reachable: bool,
) -> EgressVerdict {
    let canary = "example.com";
    let Some(domain) = allowed_domain else {
        return if canary_reachable {
            EgressVerdict {
                state: EgressFilterState::Open,
                detail: format!(
                    "No defaultNetworkRules are configured and a fresh sprite reached https://{canary} — sprite egress is unrestricted."
                ),
                remediation: Some(
                    "Set default_network_rules to an allow-list of the domains sandboxes need."
                        .to_owned(),
                ),
            }
        } else {
            EgressVerdict {
                state: EgressFilterState::Inconclusive,
                detail: format!(
                    "The canary probe to https://{canary} failed with no policy configured — indistinguishable from the canary being unreachable."
                ),
                remediation: None,
            }
        };
    };
    if allowed_reachable && !canary_reachable {
        EgressVerdict {
            state: EgressFilterState::Filtered,
            detail: format!(
                "Sprite network policy enforced: {domain} connected and non-allowlisted canary {canary} was denied."
            ),
            remediation: None,
        }
    } else if canary_reachable {
        EgressVerdict {
            state: EgressFilterState::Open,
            detail: format!(
                "The non-allowlisted canary {canary} was reachable despite the configured policy."
            ),
            remediation: Some(
                "Check the sprite network policy rules and their propagation.".to_owned(),
            ),
        }
    } else {
        EgressVerdict {
            state: EgressFilterState::Inconclusive,
            detail: format!(
                "Both allowed target {domain} and canary failed — cannot distinguish filtering from missing egress."
            ),
            remediation: None,
        }
    }
}

fn valid_policy_domain(domain: &str) -> bool {
    let bare = domain.strip_prefix("*.").unwrap_or(domain);
    if bare.is_empty()
        || bare.len() > 253
        || !bare.contains('.')
        || bare.parse::<std::net::IpAddr>().is_ok()
        || bare.ends_with(".local")
        || bare.ends_with(".internal")
    {
        return false;
    }
    bare.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label.as_bytes()[0].is_ascii_alphanumeric()
            && label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

/// Facade over one Fly Sprite supporting lifecycle no-ops, REST filesystem, policy, and service reconciliation.
pub struct SpriteSandbox<'a> {
    provider: &'a Sprites,
    pub id: String,
    pub status: Status,
    pub preview_url: String,
}

impl SpriteSandbox<'_> {
    pub fn get_preview_url(&self, _port: Option<u16>) -> &str {
        &self.preview_url
    }

    /// Sprites auto-wake on request; lifecycle transitions are no-ops.
    pub async fn start(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    pub async fn stop(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    pub async fn sleep(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    pub async fn wake(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    /// Execute a shell command inside this sprite over the WebSocket binary-framed exec protocol.
    pub async fn exec(
        &self,
        command: &str,
        opts: Option<ExecOptions>,
    ) -> Result<ExecResult, SandboxError> {
        exec::run_ws_exec(
            &self.provider.inner.endpoint,
            &self.provider.inner.authorization,
            self.provider.inner.timeout,
            &self.id,
            command,
            opts,
            None,
        )
        .await
    }

    /// Execute a shell command inside this sprite while streaming `stdin` bytes before stdin EOF.
    pub async fn exec_with_stdin(
        &self,
        command: &str,
        stdin: &[u8],
        opts: Option<ExecOptions>,
    ) -> Result<ExecResult, SandboxError> {
        exec::run_ws_exec(
            &self.provider.inner.endpoint,
            &self.provider.inner.authorization,
            self.provider.inner.timeout,
            &self.id,
            command,
            opts,
            Some(stdin),
        )
        .await
    }

    /// Upload a `.tar` or `.tar.gz` archive and extract it into `path` with hardened tar flags.
    pub async fn import_files(&self, path: &str, archive: &[u8]) -> Result<(), SandboxError> {
        let owned = OwnedSpriteSandbox {
            inner: Arc::clone(&self.provider.inner),
            id: self.id.clone(),
            status: self.status,
            preview_url: self.preview_url.clone(),
        };
        owned
            .import_files_to_path(
                path,
                archive,
                &SandboxDirectTransferOptions {
                    max_bytes: DEFAULT_IMPORT_MAX_BYTES,
                    max_archive_bytes: Some(DEFAULT_IMPORT_MAX_BYTES),
                    timeout_ms: exec::IMPORT_EXTRACT_TIMEOUT_MS,
                    cancellation: CancellationToken::new(),
                    after_extract: None,
                },
            )
            .await
    }

    pub async fn read_file(&self, path: &str) -> Result<String, SandboxError> {
        let bytes = self.read_file_bytes(path).await?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    pub async fn read_file_bytes(&self, path: &str) -> Result<Vec<u8>, SandboxError> {
        let response = send(
            self.provider
                .inner
                .client
                .request(Method::GET, &["v1", "sprites", &self.id, "fs", "read"])?
                .query(&[("workingDir", "/"), ("path", path)]),
        )
        .await?;
        Ok(body(accepted(response)?).await?)
    }

    pub async fn write_file(&self, path: &str, content: &str) -> Result<(), SandboxError> {
        self.write_file_bytes(path, content.as_bytes()).await
    }

    pub async fn write_file_bytes(&self, path: &str, content: &[u8]) -> Result<(), SandboxError> {
        let response = send(
            self.provider
                .inner
                .client
                .request(Method::PUT, &["v1", "sprites", &self.id, "fs", "write"])?
                .query(&[
                    ("workingDir", "/"),
                    ("path", path),
                    ("mkdirParents", "true"),
                ])
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .body(content.to_vec()),
        )
        .await?;
        accepted(response)?;
        Ok(())
    }

    pub async fn read_dir(&self, path: &str) -> Result<Vec<DirEntry>, SandboxError> {
        let response = send(
            self.provider
                .inner
                .client
                .request(Method::GET, &["v1", "sprites", &self.id, "fs", "list"])?
                .query(&[("workingDir", "/"), ("path", path)]),
        )
        .await?;
        let listing: FsListResponse = json(accepted(response)?).await?;
        Ok(listing
            .entries
            .into_iter()
            .map(|entry| DirEntry {
                name: entry.name,
                kind: if entry.is_dir {
                    DirEntryKind::Directory
                } else {
                    DirEntryKind::File
                },
            })
            .collect())
    }

    pub async fn delete_file(&self, path: &str) -> Result<(), SandboxError> {
        let response = send(
            self.provider
                .inner
                .client
                .request(Method::DELETE, &["v1", "sprites", &self.id, "fs", "delete"])?
                .query(&[("workingDir", "/"), ("path", path)]),
        )
        .await?;
        accepted(response)?;
        Ok(())
    }

    /// Update the sprite's memory ceiling; rejects `cpu` or `disk_mb` changes rather than silently ignoring them.
    pub async fn set_resources(&self, resources: &SandboxResources) -> Result<(), SandboxError> {
        if resources.cpu.is_some() || resources.disk_mb.is_some() {
            return Err(SandboxError::InvalidConfiguration);
        }
        if let Some(limit_mb) = resources.memory_mb {
            if limit_mb == 0 {
                return Err(SandboxError::InvalidConfiguration);
            }
            let response = send(
                self.provider
                    .inner
                    .client
                    .request(
                        Method::POST,
                        &["v1", "sprites", &self.id, "policy", "resources"],
                    )?
                    .json(&json_value!({ "memory": { "limit_mb": limit_mb } })),
            )
            .await?;
            accepted(response)?;
        }
        Ok(())
    }

    pub async fn update_network_policy(&self, rules: &[PolicyRule]) -> Result<(), SandboxError> {
        let response = send(
            self.provider
                .inner
                .client
                .request(
                    Method::POST,
                    &["v1", "sprites", &self.id, "policy", "network"],
                )?
                .json(&json_value!({ "rules": rules })),
        )
        .await?;
        accepted(response)?;
        Ok(())
    }

    pub async fn get_service(&self, name: &str) -> Result<Option<SpriteService>, SandboxError> {
        if !valid_dns_label(name) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let response = send(
            self.provider
                .inner
                .client
                .request(Method::GET, &["v1", "sprites", &self.id, "services", name])?,
        )
        .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        Ok(Some(json(accepted(response)?).await?))
    }

    pub async fn stop_service(&self, name: &str) -> Result<(), SandboxError> {
        if !valid_dns_label(name) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let response = send(self.provider.inner.client.request(
            Method::POST,
            &["v1", "sprites", &self.id, "services", name, "stop"],
        )?)
        .await?;
        if matches!(
            response.status(),
            StatusCode::NOT_FOUND | StatusCode::CONFLICT
        ) {
            return Ok(());
        }
        accepted(response)?;
        Ok(())
    }

    pub async fn delete_service(&self, name: &str) -> Result<(), SandboxError> {
        if !valid_dns_label(name) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let response = send(self.provider.inner.client.request(
            Method::DELETE,
            &["v1", "sprites", &self.id, "services", name],
        )?)
        .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(());
        }
        accepted(response)?;
        Ok(())
    }

    /// Reconcile a supervised service: stop + delete on definition drift, PUT, and read back to verify it took effect.
    pub async fn ensure_service(&self, spec: &ServiceSpec) -> Result<(), SandboxError> {
        if !valid_dns_label(&spec.name) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let existing = self.get_service(&spec.name).await?;
        let matches_existing = existing
            .as_ref()
            .is_some_and(|definition| service_matches(definition, spec));
        if existing.is_some() && !matches_existing {
            let _ = self.stop_service(&spec.name).await;
            let _ = self.delete_service(&spec.name).await;
        }
        if !matches_existing {
            let mut body_map = Map::new();
            body_map.insert("cmd".into(), Value::String(spec.cmd.clone()));
            body_map.insert(
                "args".into(),
                serde_json::to_value(&spec.args).map_err(|_| HttpError::InvalidRequest)?,
            );
            if let Some(dir) = &spec.dir
                && !dir.is_empty()
            {
                body_map.insert("dir".into(), Value::String(dir.clone()));
            }
            if let Some(env) = &spec.env {
                body_map.insert(
                    "env".into(),
                    serde_json::to_value(env).map_err(|_| HttpError::InvalidRequest)?,
                );
            }
            if let Some(port) = spec.http_port {
                body_map.insert("http_port".into(), Value::from(port));
            }
            let response = send(
                self.provider
                    .inner
                    .client
                    .request(
                        Method::PUT,
                        &["v1", "sprites", &self.id, "services", &spec.name],
                    )?
                    .json(&body_map),
            )
            .await?;
            accepted(response)?;
        }
        let final_state = self.get_service(&spec.name).await?;
        if !final_state
            .as_ref()
            .is_some_and(|definition| service_matches(definition, spec))
        {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(())
    }
}

/// Top-level helper mirroring `ensureService(sprite, spec)` in TypeScript.
pub async fn ensure_service(
    sprite: &SpriteSandbox<'_>,
    spec: &ServiceSpec,
) -> Result<(), SandboxError> {
    sprite.ensure_service(spec).await
}

fn service_matches(definition: &SpriteService, desired: &ServiceSpec) -> bool {
    if definition.cmd != desired.cmd
        || definition.args != desired.args
        || definition.dir.as_deref().unwrap_or("") != desired.dir.as_deref().unwrap_or("")
        || (desired.http_port.is_some() && definition.http_port != desired.http_port)
    {
        return false;
    }
    let Some(desired_env) = &desired.env else {
        return true;
    };
    let empty = BTreeMap::new();
    let current_env = definition.env.as_ref().unwrap_or(&empty);
    current_env == desired_env
}

#[async_trait]
impl SandboxInventory for Sprites {
    fn name(&self) -> &'static str {
        "flyio-sprites"
    }

    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError> {
        if !self.owned(id) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let response = send(
            self.inner
                .client
                .request(Method::GET, &["v1", "sprites", id])?,
        )
        .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let sprite: Sprite = json(accepted(response)?).await?;
        if sprite.name != id {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(Some(sprite.descriptor()))
    }

    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        let mut result = Vec::new();
        for sprite in self.inner.list_raw().await? {
            let descriptor = sprite.descriptor();
            if query.matches(&descriptor) {
                result.push(descriptor);
            }
        }
        Ok(result)
    }
}

#[derive(Deserialize)]
struct Page {
    sprites: Vec<Sprite>,
    #[serde(default)]
    has_more: bool,
    next_continuation_token: Option<String>,
}

#[derive(Deserialize)]
struct FsListResponse {
    #[serde(default)]
    entries: Vec<FsEntry>,
}

#[derive(Deserialize)]
struct FsEntry {
    name: String,
    #[serde(rename = "isDir", default)]
    is_dir: bool,
    #[serde(default)]
    size: Option<u64>,
}

#[derive(Deserialize)]
struct Sprite {
    name: String,
    status: Option<String>,
    url: Option<String>,
    created_at: Option<String>,
    last_running_at: Option<String>,
    labels: Option<BTreeMap<String, String>>,
}

impl Sprite {
    fn descriptor(self) -> Descriptor {
        let labels = self.labels.unwrap_or_default();
        let status = map_sprite_status(self.status.as_deref());
        Descriptor {
            id: self.name,
            project_id: labels.get("projectId").cloned(),
            status,
            labels,
            created_at: self.created_at.and_then(|value| value.parse().ok()),
            started_at: self.last_running_at.and_then(|value| value.parse().ok()),
            template_ref: None,
            volume_name: None,
            ports: Vec::new(),
        }
    }
}

/// Map a Fly Sprites status string onto the core four-state union.
pub fn map_sprite_status(status: Option<&str>) -> Status {
    match status.unwrap_or("").to_ascii_lowercase().as_str() {
        "running" => Status::Running,
        "warm" => Status::Sleeping,
        "cold" => Status::Stopped,
        _ => Status::Creating,
    }
}

fn valid_env_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

fn validate_env_names(env: &BTreeMap<String, String>) -> Result<(), SandboxError> {
    if env.keys().any(|name| !valid_env_name(name)) {
        return Err(SandboxError::InvalidConfiguration);
    }
    Ok(())
}

/// Render `export K='v'` lines for `/etc/mol/env`, validating shell identifiers and stripping CR/LF.
pub fn render_platform_env(env: &BTreeMap<String, String>) -> Result<String, SandboxError> {
    validate_env_names(env)?;
    let mut output = String::new();
    for (key, value) in env {
        let sanitized: String = value
            .chars()
            .filter(|&ch| ch != '\r' && ch != '\n')
            .collect();
        let escaped = sanitized.replace('\'', "'\"'\"'");
        output.push_str("export ");
        output.push_str(key);
        output.push_str("='");
        output.push_str(&escaped);
        output.push_str("'\n");
    }
    if output.is_empty() {
        output.push('\n');
    }
    Ok(output)
}

fn valid_dns_label(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && (name.as_bytes()[0].is_ascii_lowercase() || name.as_bytes()[0].is_ascii_digit())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn valid_prefix(prefix: &str) -> bool {
    !prefix.is_empty()
        && prefix.len() < 63
        && prefix.as_bytes()[0].is_ascii_lowercase()
        && prefix
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

pub fn sprite_name_for(prefix: &str, project: &str) -> Result<String, SandboxError> {
    if !valid_prefix(prefix) {
        return Err(SandboxError::InvalidConfiguration);
    }
    let normalized = project.to_lowercase();
    let suffix = normalized
        .split(|character: char| {
            !character.is_ascii_lowercase() && !character.is_ascii_digit() && character != '-'
        })
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let suffix = suffix.trim_matches('-');
    if suffix.is_empty() {
        return Err(SandboxError::InvalidConfiguration);
    }
    let mut name = format!("{prefix}{suffix}");
    name.truncate(63);
    Ok(name)
}
