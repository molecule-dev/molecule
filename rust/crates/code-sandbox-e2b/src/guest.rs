//! E2B guest `envd` transport, ConnectRPC process execution, filesystem API, and archive leases.

use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use http::{HeaderName, Method, StatusCode, header};
use molecule_api::{
    code_sandbox::{
        DirEntry, DirEntryType, ExecOptions, ExecResult, SandboxArchiveDownload,
        SandboxArchiveExportOptions, SandboxDirectTransferOptions, SandboxError,
    },
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_http::{ServiceClient, accepted, body_with_limit, json, send};
use serde::{Deserialize, Serialize};
use url::Url;

pub(crate) const ENVD_PORT: &str = "49983";
const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
const MAX_EXEC_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_EXEC_FRAME_BYTES: usize = 1024 * 1024;
const IMPORT_PIECE_BYTES: usize = 8 * 1024 * 1024;
const CONNECT_JSON: &str = "application/connect+json";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
pub(crate) struct GuestState {
    pub(crate) endpoint: String,
    pub(crate) domain: String,
    pub(crate) token: Option<SecretValue>,
    pub(crate) envd_version: Option<String>,
}

impl GuestState {
    pub(crate) fn new(
        sandbox_id: &str,
        guest_url_override: Option<&str>,
        sandbox_domain: &str,
        domain: Option<&str>,
        token: Option<SecretValue>,
        envd_version: Option<String>,
    ) -> Self {
        let resolved_domain = domain
            .filter(|d| !d.is_empty())
            .unwrap_or(sandbox_domain)
            .to_owned();
        let endpoint = guest_url_override
            .filter(|u| !u.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("https://{ENVD_PORT}-{sandbox_id}.{resolved_domain}"));
        Self {
            endpoint,
            domain: resolved_domain,
            token,
            envd_version,
        }
    }
}

pub(crate) struct GuestClient {
    sandbox_id: String,
    timeout: Duration,
    state: Mutex<GuestState>,
}

impl GuestClient {
    pub(crate) fn new(sandbox_id: String, timeout: Duration, state: GuestState) -> Self {
        Self {
            sandbox_id,
            timeout,
            state: Mutex::new(state),
        }
    }

    pub(crate) fn update(&self, state: GuestState) {
        if let Ok(mut guard) = self.state.lock() {
            *guard = state;
        }
    }

    pub(crate) fn snapshot_state(&self) -> GuestState {
        self.state
            .lock()
            .expect("guest state lock poisoned")
            .clone()
    }

    fn service_client(
        &self,
        timeout: Duration,
    ) -> Result<(ServiceClient, GuestState), SandboxError> {
        let state = self.snapshot_state();
        let credential = state
            .token
            .as_ref()
            .filter(|t| !t.expose().is_empty())
            .map(|t| {
                (
                    HeaderName::from_static("x-access-token"),
                    t.expose().to_owned(),
                )
            });
        let client = ServiceClient::new(&state.endpoint, credential, timeout)?;
        Ok((client, state))
    }

    pub(crate) async fn read_file_bytes(&self, path: &str) -> Result<Vec<u8>, SandboxError> {
        validate_guest_path(path, false)?;
        let (client, _) = self.service_client(self.timeout)?;
        let request = client
            .request(Method::GET, &["files"])?
            .header("e2b-sandbox-id", &self.sandbox_id)
            .header("e2b-sandbox-port", ENVD_PORT)
            .query(&[("path", path)]);
        let response = send(request).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SandboxError::NotFound);
        }
        Ok(body_with_limit(accepted(response)?, MAX_FILE_BYTES).await?)
    }

    pub(crate) async fn write_file_bytes(
        &self,
        path: &str,
        content: &[u8],
    ) -> Result<(), SandboxError> {
        validate_guest_path(path, false)?;
        if content.len() > MAX_FILE_BYTES {
            return Err(SandboxError::InvalidConfiguration);
        }
        let filename = path.rsplit('/').next().unwrap_or("file");
        let boundary = format!("----molecule-e2b-{}", next_nonce());
        let mut body = Vec::with_capacity(content.len() + 256);
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{}\"\r\nContent-Type: application/octet-stream\r\n\r\n",
                filename.replace(['"', '\r', '\n'], "_")
            )
            .as_bytes(),
        );
        body.extend_from_slice(content);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

        let (client, _) = self.service_client(self.timeout)?;
        let request = client
            .request(Method::POST, &["files"])?
            .header("e2b-sandbox-id", &self.sandbox_id)
            .header("e2b-sandbox-port", ENVD_PORT)
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .query(&[("path", path)])
            .body(body);
        let response = send(request).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SandboxError::NotFound);
        }
        accepted(response)?;
        Ok(())
    }

    pub(crate) async fn delete_file(&self, path: &str) -> Result<(), SandboxError> {
        validate_guest_path(path, false)?;
        let (client, _) = self.service_client(self.timeout)?;
        let request = client
            .request(Method::POST, &["filesystem.Filesystem", "Remove"])?
            .header("e2b-sandbox-id", &self.sandbox_id)
            .header("e2b-sandbox-port", ENVD_PORT)
            .header("connect-protocol-version", "1")
            .json(&PathBody { path });
        let response = send(request).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SandboxError::NotFound);
        }
        accepted(response)?;
        Ok(())
    }

    pub(crate) async fn list_dir_rpc(&self, path: &str) -> Result<Vec<DirEntry>, SandboxError> {
        validate_guest_path(path, true)?;
        let (client, _) = self.service_client(self.timeout)?;
        let request = client
            .request(Method::POST, &["filesystem.Filesystem", "ListDir"])?
            .header("e2b-sandbox-id", &self.sandbox_id)
            .header("e2b-sandbox-port", ENVD_PORT)
            .header("connect-protocol-version", "1")
            .json(&ListDirBody { path, depth: 1 });
        let response = send(request).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SandboxError::NotFound);
        }
        let wire: ListDirWire = json(accepted(response)?).await?;
        let mut out = Vec::with_capacity(wire.entries.len());
        for entry in wire.entries {
            if entry.name.is_empty()
                || entry.name == "."
                || entry.name == ".."
                || entry.name.contains('/')
                || entry.name.contains('\0')
            {
                return Err(SandboxError::Transport(HttpError::InvalidResponse));
            }
            let is_dir = matches!(
                entry.kind.as_ref(),
                Some(FileTypeWire::Str(s)) if s == "FILE_TYPE_DIRECTORY"
            ) || matches!(entry.kind, Some(FileTypeWire::Num(2)));
            let size = entry.size.and_then(|s| match s {
                SizeWire::Num(v) => Some(v),
                SizeWire::Str(v) => v.parse::<u64>().ok(),
            });
            out.push(DirEntry {
                name: entry.name,
                entry_type: if is_dir {
                    DirEntryType::Directory
                } else {
                    DirEntryType::File
                },
                size,
                symlink_target: entry.symlink_target.filter(|s| !s.is_empty()),
            });
        }
        Ok(out)
    }

    pub(crate) async fn exec(
        &self,
        command: &str,
        opts: Option<ExecOptions>,
    ) -> Result<ExecResult, SandboxError> {
        if command.trim().is_empty() || command.len() > 65_536 || command.contains('\0') {
            return Err(SandboxError::InvalidConfiguration);
        }
        let opts = opts.unwrap_or_default();
        if let Some(ref cwd) = opts.cwd {
            validate_guest_path(cwd, true)?;
        }
        let timeout_ms = opts.timeout.unwrap_or(30_000);
        if !(1..=3_600_000).contains(&timeout_ms) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let timeout = Duration::from_millis(timeout_ms);
        let payload = encode_start_process_frame(command, &opts)?;

        let (client, _) = self.service_client(timeout)?;
        let request = client
            .request(Method::POST, &["process.Process", "Start"])?
            .header("e2b-sandbox-id", &self.sandbox_id)
            .header("e2b-sandbox-port", ENVD_PORT)
            .header(header::CONTENT_TYPE, CONNECT_JSON)
            .header(header::ACCEPT, CONNECT_JSON)
            .header("connect-protocol-version", "1")
            .header("connect-timeout-ms", timeout_ms.to_string())
            .body(payload);
        let response = send(request).await?;
        let raw = body_with_limit(accepted(response)?, MAX_EXEC_OUTPUT_BYTES + 256 * 1024).await?;
        decode_process_stream(&raw)
    }

    pub(crate) async fn read_dir(&self, path: &str) -> Result<Vec<DirEntry>, SandboxError> {
        validate_guest_path(path, true)?;
        let dir_path = if path.ends_with('/') {
            path.to_owned()
        } else {
            format!("{path}/")
        };
        let cmd = format!("ls -la --time-style=+%s {}", shell_quote(&dir_path));
        match self.exec(&cmd, None).await {
            Ok(res) if res.exit_code == 0 => Ok(parse_ls_la(&res.stdout)),
            Ok(res) => {
                if res.stderr.contains("No such file") {
                    Err(SandboxError::NotFound)
                } else {
                    self.list_dir_rpc(path).await
                }
            }
            Err(_) => self.list_dir_rpc(path).await,
        }
    }

    pub(crate) async fn export_files(
        &self,
        opts: &SandboxArchiveExportOptions,
    ) -> Result<Vec<u8>, SandboxError> {
        if opts.max_bytes == 0 || opts.timeout_ms == 0 {
            return Err(SandboxError::InvalidConfiguration);
        }
        let tar_path = format!("/tmp/mol-export-{}.tar", next_nonce());
        let cmd = format!("tar cf {} -C / workspace", shell_quote(&tar_path));
        let res = self
            .exec(
                &cmd,
                Some(ExecOptions {
                    timeout: Some(opts.timeout_ms),
                    ..ExecOptions::default()
                }),
            )
            .await?;
        if res.exit_code != 0 {
            let _ = self.delete_file(&tar_path).await;
            return Err(SandboxError::ExecutionFailed(format!(
                "export_files tar failed ({}): {}",
                res.exit_code,
                res.stderr.trim()
            )));
        }
        let read_result = self.read_file_bytes(&tar_path).await;
        let _ = self.delete_file(&tar_path).await;
        let bytes = read_result?;
        let limit = opts.max_archive_bytes.unwrap_or(opts.max_bytes);
        if (bytes.len() as u64) > limit {
            return Err(SandboxError::InvalidConfiguration);
        }
        Ok(bytes)
    }

    pub(crate) async fn export_archive(
        self: &Arc<Self>,
        opts: &SandboxArchiveExportOptions,
    ) -> Result<Arc<dyn SandboxArchiveDownload>, SandboxError> {
        let max_archive = opts.max_archive_bytes.unwrap_or(opts.max_bytes);
        if opts.max_bytes == 0 || max_archive == 0 || opts.timeout_ms < 1_000 {
            return Err(SandboxError::InvalidConfiguration);
        }
        let archive = format!("/tmp/mol-export-{}.tar.gz", next_nonce());
        let quoted = shell_quote(&archive);
        let script = format!(
            "set -e; umask 077; bytes=$(du -sb -- /workspace); bytes=${{bytes%%[!0-9]*}}; \
             [ \"$bytes\" -le {} ] || exit 65; \
             tar -czf {quoted} -C / -- workspace; \
             [ \"$(stat -c %s -- {quoted})\" -le {max_archive} ] || exit 65",
            opts.max_bytes
        );
        let res = self
            .exec(
                &script,
                Some(ExecOptions {
                    timeout: Some(opts.timeout_ms),
                    ..ExecOptions::default()
                }),
            )
            .await?;
        if res.exit_code != 0 {
            let _ = self.delete_file(&archive).await;
            return Err(SandboxError::ExecutionFailed(
                "export_archive preparation failed".to_owned(),
            ));
        }

        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| SandboxError::Io("system clock error".into()))?
            .as_secs();
        let ttl_secs = (opts.timeout_ms / 1_000).max(1);
        let expires_secs = now_secs.saturating_add(ttl_secs);
        let signed = match self.signed_archive_url(&archive, expires_secs) {
            Ok(url) => url,
            Err(err) => {
                let _ = self.delete_file(&archive).await;
                return Err(err);
            }
        };

        Ok(Arc::new(E2bArchiveDownload {
            guest: Arc::clone(self),
            archive_path: archive,
            url: SecretValue::new(signed),
            expires_at_ms: (expires_secs as i64).saturating_mul(1_000),
            disposed: AtomicBool::new(false),
        }))
    }

    pub(crate) fn signed_archive_url(
        &self,
        archive_path: &str,
        expires_unix_secs: u64,
    ) -> Result<String, SandboxError> {
        let state = self.snapshot_state();
        let token = state
            .token
            .as_ref()
            .map(SecretValue::expose)
            .filter(|t| !t.is_empty())
            .ok_or(SandboxError::Unsupported)?;
        let version = state.envd_version.as_deref().unwrap_or("1.0.0");
        let trimmed = version.strip_prefix('v').unwrap_or(version);
        let mut parts = trimmed.split('.');
        let major = parts
            .next()
            .and_then(|p| p.parse::<u32>().ok())
            .ok_or(SandboxError::Unsupported)?;
        let minor = parts
            .next()
            .and_then(|p| p.parse::<u32>().ok())
            .ok_or(SandboxError::Unsupported)?;

        let username = if major == 0 && minor < 4 { "user" } else { "" };
        let exp_str = expires_unix_secs.to_string();
        let signing_input = format!("{archive_path}:read:{username}:{token}:{exp_str}");
        let digest = sha256(signing_input.as_bytes());
        let signature = format!("v1_{}", base64_encode_raw_std(&digest));

        let mut url = Url::parse(&format!(
            "https://{ENVD_PORT}-{}.{}/files",
            self.sandbox_id, state.domain
        ))
        .map_err(|_| SandboxError::InvalidConfiguration)?;
        {
            let mut query = url.query_pairs_mut();
            query.append_pair("path", archive_path);
            if !username.is_empty() {
                query.append_pair("username", username);
            }
            query.append_pair("signature", &signature);
            query.append_pair("signature_expiration", &exp_str);
        }
        Ok(url.into())
    }

    pub(crate) async fn import_files(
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
        let nonce = next_nonce();
        let tar_path = format!("/tmp/mol-import-{nonce}.tar");
        let piece_path = format!("{tar_path}.piece");
        let timeout = Some(opts.timeout_ms.max(1));

        let result: Result<(), SandboxError> = async {
            if archive.is_empty() {
                let res = self
                    .exec(
                        &format!(": > {}", shell_quote(&tar_path)),
                        Some(ExecOptions {
                            timeout,
                            ..ExecOptions::default()
                        }),
                    )
                    .await?;
                if res.exit_code != 0 {
                    return Err(SandboxError::ExecutionFailed(format!(
                        "import_files empty init failed: {}",
                        res.stderr.trim()
                    )));
                }
            } else {
                for (index, chunk) in archive.chunks(IMPORT_PIECE_BYTES).enumerate() {
                    if opts.cancellation.is_cancelled() {
                        return Err(SandboxError::Timeout);
                    }
                    self.write_file_bytes(&piece_path, chunk).await?;
                    let redir = if index == 0 { ">" } else { ">>" };
                    let cmd = format!(
                        "cat {} {redir} {} && rm -f {}",
                        shell_quote(&piece_path),
                        shell_quote(&tar_path),
                        shell_quote(&piece_path)
                    );
                    let res = self
                        .exec(
                            &cmd,
                            Some(ExecOptions {
                                timeout,
                                ..ExecOptions::default()
                            }),
                        )
                        .await?;
                    if res.exit_code != 0 {
                        return Err(SandboxError::ExecutionFailed(format!(
                            "import_files spool failed ({}): {}",
                            res.exit_code,
                            res.stderr.trim()
                        )));
                    }
                }
            }

            let extract = format!(
                "mkdir -p /workspace && tar xf {} -C /workspace --no-same-owner --no-same-permissions",
                shell_quote(&tar_path)
            );
            let res = self
                .exec(
                    &extract,
                    Some(ExecOptions {
                        timeout,
                        ..ExecOptions::default()
                    }),
                )
                .await?;
            if res.exit_code != 0 {
                return Err(SandboxError::ExecutionFailed(format!(
                    "import_files tar extract failed ({}): {}",
                    res.exit_code,
                    res.stderr.trim()
                )));
            }
            if let Some(ref hook) = opts.after_extract
                && !hook.trim().is_empty()
            {
                let hook_res = self
                    .exec(
                        hook,
                        Some(ExecOptions {
                            timeout,
                            ..ExecOptions::default()
                        }),
                    )
                    .await?;
                if hook_res.exit_code != 0 {
                    return Err(SandboxError::ExecutionFailed(format!(
                        "import_files after_extract failed ({}): {}",
                        hook_res.exit_code,
                        hook_res.stderr.trim()
                    )));
                }
            }
            Ok(())
        }
        .await;

        let _ = self
            .exec(
                &format!(
                    "rm -f {} {}",
                    shell_quote(&tar_path),
                    shell_quote(&piece_path)
                ),
                Some(ExecOptions {
                    timeout: Some(10_000),
                    ..ExecOptions::default()
                }),
            )
            .await;
        result
    }
}

struct E2bArchiveDownload {
    guest: Arc<GuestClient>,
    archive_path: String,
    url: SecretValue,
    expires_at_ms: i64,
    disposed: AtomicBool,
}

#[async_trait]
impl SandboxArchiveDownload for E2bArchiveDownload {
    fn url(&self) -> &SecretValue {
        &self.url
    }

    fn expires_at(&self) -> i64 {
        self.expires_at_ms
    }

    async fn dispose(&self) -> Result<(), SandboxError> {
        if self.disposed.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        match self.guest.delete_file(&self.archive_path).await {
            Ok(()) | Err(SandboxError::NotFound) => Ok(()),
            Err(err) => Err(err),
        }
    }
}

#[derive(Serialize)]
struct PathBody<'a> {
    path: &'a str,
}

#[derive(Serialize)]
struct ListDirBody<'a> {
    path: &'a str,
    depth: u32,
}

#[derive(Deserialize)]
struct ListDirWire {
    #[serde(default)]
    entries: Vec<ListDirEntryWire>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListDirEntryWire {
    name: String,
    #[serde(rename = "type")]
    kind: Option<FileTypeWire>,
    size: Option<SizeWire>,
    symlink_target: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum FileTypeWire {
    Str(String),
    Num(u32),
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SizeWire {
    Num(u64),
    Str(String),
}

pub(crate) fn next_nonce() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{nanos:x}-{seq:x}")
}

pub(crate) fn validate_guest_path(path: &str, allow_root: bool) -> Result<(), SandboxError> {
    if path.is_empty()
        || path.len() > 2048
        || !path.starts_with('/')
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

pub(crate) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub(crate) fn parse_ls_la(stdout: &str) -> Vec<DirEntry> {
    let mut entries = Vec::new();
    for line in stdout.lines().map(str::trim).filter(|l| !l.is_empty()) {
        if line.starts_with("total ") {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 7 {
            continue;
        }
        let raw_name = parts[6..].join(" ");
        let is_symlink = line.starts_with('l');
        let (name, symlink_target) = if is_symlink {
            if let Some((n, t)) = raw_name.split_once(" -> ") {
                (n.to_owned(), Some(t.to_owned()))
            } else {
                (raw_name, None)
            }
        } else {
            (raw_name, None)
        };
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        let size = parts[4].parse::<u64>().ok();
        entries.push(DirEntry {
            name,
            entry_type: if line.starts_with('d') {
                DirEntryType::Directory
            } else {
                DirEntryType::File
            },
            size,
            symlink_target,
        });
    }
    entries
}

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub(crate) fn encode_start_process_frame(
    command: &str,
    opts: &ExecOptions,
) -> Result<Vec<u8>, SandboxError> {
    let mut body = String::from(r#"{"process":{"cmd":"/bin/bash","args":["-l","-c","#);
    body.push_str(&json_escape(command));
    body.push(']');
    if let Some(ref cwd) = opts.cwd {
        body.push_str(r#","cwd":"#);
        body.push_str(&json_escape(cwd));
    }
    if let Some(ref env) = opts.env
        && !env.is_empty()
    {
        body.push_str(r#","envs":{"#);
        for (i, (k, v)) in env.iter().enumerate() {
            if i > 0 {
                body.push(',');
            }
            body.push_str(&json_escape(k));
            body.push(':');
            body.push_str(&json_escape(v));
        }
        body.push('}');
    }
    body.push_str(r#"},"stdin":false}"#);

    let data = body.into_bytes();
    if data.len() > MAX_EXEC_FRAME_BYTES {
        return Err(SandboxError::InvalidConfiguration);
    }
    let mut framed = Vec::with_capacity(5 + data.len());
    framed.push(0u8);
    framed.extend_from_slice(&(data.len() as u32).to_be_bytes());
    framed.extend_from_slice(&data);
    Ok(framed)
}

pub(crate) fn decode_process_stream(raw: &[u8]) -> Result<ExecResult, SandboxError> {
    let mut offset = 0usize;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code: Option<i32> = None;

    while offset < raw.len() {
        if offset + 5 > raw.len() {
            return Err(SandboxError::Transport(HttpError::InvalidResponse));
        }
        let flag = raw[offset];
        let len = u32::from_be_bytes([
            raw[offset + 1],
            raw[offset + 2],
            raw[offset + 3],
            raw[offset + 4],
        ]) as usize;
        offset += 5;
        if len > MAX_EXEC_FRAME_BYTES || (flag != 0 && flag != 2) || offset + len > raw.len() {
            return Err(SandboxError::Transport(HttpError::InvalidResponse));
        }
        let payload = std::str::from_utf8(&raw[offset..offset + len])
            .map_err(|_| SandboxError::Transport(HttpError::InvalidResponse))?;
        offset += len;

        let parsed =
            parse_json(payload).ok_or(SandboxError::Transport(HttpError::InvalidResponse))?;
        if flag == 2 {
            if let Some(err) = parsed.get("error")
                && !matches!(err, JsonVal::Null)
            {
                return Err(SandboxError::ExecutionFailed(
                    "E2B ConnectRPC stream ended with error".to_owned(),
                ));
            }
            break;
        }

        let Some(event) = parsed.get("event") else {
            return Err(SandboxError::Transport(HttpError::InvalidResponse));
        };
        if let Some(data) = event.get("data") {
            if let Some(b64) = data.get("stdout").and_then(JsonVal::as_str) {
                let bytes = base64_decode(b64)
                    .ok_or(SandboxError::Transport(HttpError::InvalidResponse))?;
                if stdout.len() + stderr.len() + bytes.len() > MAX_EXEC_OUTPUT_BYTES {
                    return Err(SandboxError::Transport(HttpError::InvalidResponse));
                }
                stdout.extend_from_slice(&bytes);
            }
            if let Some(b64) = data.get("stderr").and_then(JsonVal::as_str) {
                let bytes = base64_decode(b64)
                    .ok_or(SandboxError::Transport(HttpError::InvalidResponse))?;
                if stdout.len() + stderr.len() + bytes.len() > MAX_EXEC_OUTPUT_BYTES {
                    return Err(SandboxError::Transport(HttpError::InvalidResponse));
                }
                stderr.extend_from_slice(&bytes);
            }
        } else if let Some(end) = event.get("end") {
            let code = end.get("exitCode").and_then(JsonVal::as_i64).unwrap_or(0) as i32;
            let err_msg = end.get("error").and_then(JsonVal::as_str).unwrap_or("");
            if code < -1 || (code == 0 && !err_msg.is_empty()) {
                return Err(SandboxError::ExecutionFailed(err_msg.to_owned()));
            }
            exit_code = Some(code);
        }
    }

    let exit_code = exit_code.ok_or(SandboxError::Transport(HttpError::InvalidResponse))?;
    Ok(ExecResult {
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        exit_code,
    })
}

enum JsonVal {
    Null,
    Bool,
    Num(i64),
    Str(String),
    Arr,
    Obj(BTreeMap<String, JsonVal>),
}

impl JsonVal {
    fn get(&self, key: &str) -> Option<&JsonVal> {
        match self {
            Self::Obj(map) => map.get(key),
            _ => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    fn as_i64(&self) -> Option<i64> {
        match self {
            Self::Num(n) => Some(*n),
            _ => None,
        }
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

fn parse_json(input: &str) -> Option<JsonVal> {
    let mut parser = JsonParser {
        bytes: input.as_bytes(),
        pos: 0,
    };
    let val = parser.parse_value()?;
    parser.skip_ws();
    (parser.pos == parser.bytes.len()).then_some(val)
}

impl<'a> JsonParser<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn parse_value(&mut self) -> Option<JsonVal> {
        self.skip_ws();
        match self.peek()? {
            b'{' => self.parse_obj(),
            b'[' => self.parse_arr(),
            b'"' => self.parse_str().map(JsonVal::Str),
            b't' => self.expect(b"true").map(|()| JsonVal::Bool),
            b'f' => self.expect(b"false").map(|()| JsonVal::Bool),
            b'n' => self.expect(b"null").map(|()| JsonVal::Null),
            b'-' | b'0'..=b'9' => self.parse_num(),
            _ => None,
        }
    }

    fn expect(&mut self, lit: &[u8]) -> Option<()> {
        if self.bytes.get(self.pos..self.pos + lit.len()) == Some(lit) {
            self.pos += lit.len();
            Some(())
        } else {
            None
        }
    }

    fn parse_obj(&mut self) -> Option<JsonVal> {
        self.pos += 1;
        let mut map = BTreeMap::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Some(JsonVal::Obj(map));
        }
        loop {
            self.skip_ws();
            let key = self.parse_str()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return None;
            }
            self.pos += 1;
            let val = self.parse_value()?;
            map.insert(key, val);
            self.skip_ws();
            match self.peek()? {
                b',' => self.pos += 1,
                b'}' => {
                    self.pos += 1;
                    return Some(JsonVal::Obj(map));
                }
                _ => return None,
            }
        }
    }

    fn parse_arr(&mut self) -> Option<JsonVal> {
        self.pos += 1;
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Some(JsonVal::Arr);
        }
        loop {
            let _ = self.parse_value()?;
            self.skip_ws();
            match self.peek()? {
                b',' => self.pos += 1,
                b']' => {
                    self.pos += 1;
                    return Some(JsonVal::Arr);
                }
                _ => return None,
            }
        }
    }

    fn parse_str(&mut self) -> Option<String> {
        if self.peek() != Some(b'"') {
            return None;
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            self.pos += 1;
            match b {
                b'"' => return Some(out),
                b'\\' => {
                    let esc = *self.bytes.get(self.pos)?;
                    self.pos += 1;
                    match esc {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let hex = std::str::from_utf8(self.bytes.get(self.pos..self.pos + 4)?)
                                .ok()?;
                            self.pos += 4;
                            let code = u32::from_str_radix(hex, 16).ok()?;
                            out.push(char::from_u32(code).unwrap_or('\u{FFFD}'));
                        }
                        _ => return None,
                    }
                }
                _ if b < 0x80 => out.push(b as char),
                _ => {
                    let start = self.pos - 1;
                    let s = std::str::from_utf8(&self.bytes[start..]).ok()?;
                    let ch = s.chars().next()?;
                    self.pos = start + ch.len_utf8();
                    out.push(ch);
                }
            }
        }
        None
    }

    fn parse_num(&mut self) -> Option<JsonVal> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        while self.pos < self.bytes.len()
            && matches!(
                self.bytes[self.pos],
                b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-'
            )
        {
            self.pos += 1;
        }
        let raw = std::str::from_utf8(&self.bytes[start..self.pos]).ok()?;
        let num = raw
            .parse::<i64>()
            .or_else(|_| raw.parse::<f64>().map(|v| v as i64))
            .ok()?;
        Some(JsonVal::Num(num))
    }
}

fn base64_encode_raw_std(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        }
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
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => 64,
            _ => return None,
        };
        vals.push(v);
    }
    while vals.len() % 4 != 0 {
        vals.push(64);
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

fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut msg = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for block in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, chunk) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}
