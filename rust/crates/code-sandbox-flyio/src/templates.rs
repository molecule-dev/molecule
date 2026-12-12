//! Warm-start template capture, restore, manifest, and lease management for Fly Machines.

use std::sync::atomic::{AtomicU64, Ordering};

use chrono::{DateTime, Utc};
use molecule_api::code_sandbox::{
    CommitTemplateOptions, ExecResult, ListTemplatesOptions, SandboxError, SandboxTemplate,
};
use serde::{Deserialize, Serialize};

use crate::{storage::ObjectStore, utilities::shell_quote};

/// Default maximum single-PUT archive size (5 GiB, S3 single-PUT ceiling).
pub const MAX_ARCHIVE_BYTES: u64 = 5 * 1024 * 1024 * 1024;

/// Default wall-clock budget for capture or restore transfers (ms).
pub const DEFAULT_TRANSFER_TIMEOUT_MS: u64 = 900_000;

/// Default lifetime of a presigned capture/restore URL (seconds).
pub const DEFAULT_PRESIGN_EXPIRY_SECONDS: u64 = 3_600;

/// Grace period added to `transfer_timeout_ms` when judging whether a restore lease is still live.
pub const LEASE_GRACE_MS: i64 = 120_000;

/// Exit status emitted by capture scripts when the archive exceeds `max_archive_bytes`.
pub const EXIT_ARCHIVE_TOO_LARGE: i32 = 90;

/// Exit status emitted by restore scripts if a setuid/setgid file survived the sweep.
pub const EXIT_SETUID_SURVIVED: i32 = 91;

/// Exit status emitted by capture scripts when `tar` failed outright.
pub const EXIT_TAR_FAILED: i32 = 92;

const MANIFEST_OBJECT: &str = "manifest.json";
const ARCHIVE_OBJECT: &str = "archive.tar.gz";
const LEASES_SEGMENT: &str = "leases";
const MANIFEST_SCHEMA: u32 = 1;

static LEASE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Control-plane manifest stored beside a template archive in object storage.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateManifest {
    pub schema: u32,
    pub id: String,
    pub capture_paths: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// Validate a caller-supplied template ID verbatim (rejected rather than sanitized).
pub fn assert_template_id(template_id: &str) -> Result<(), SandboxError> {
    let bytes = template_id.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 111
        || !(bytes[0].is_ascii_alphanumeric() || bytes[0] == b'_')
        || !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(SandboxError::InvalidConfiguration);
    }
    Ok(())
}

/// Validate an absolute capture path before interpolating into `tar` / `sh -c`.
pub fn assert_capture_path(path: &str) -> Result<(), SandboxError> {
    if !path.starts_with('/')
        || path.split('/').any(|seg| seg == "..")
        || path
            .bytes()
            .any(|b| matches!(b, b'\0' | b'\n' | b'\r' | b'*' | b'?' | b'[' | b']'))
    {
        return Err(SandboxError::InvalidConfiguration);
    }
    if archive_member(path).is_empty() {
        return Err(SandboxError::InvalidConfiguration);
    }
    Ok(())
}

/// Convert an absolute capture path into a relative `tar -C /` member name.
pub fn archive_member(path: &str) -> String {
    path.trim_matches('/').to_owned()
}

pub fn template_prefix(store: &dyn ObjectStore, template_id: &str) -> String {
    let p = store.prefix().trim_matches('/');
    if p.is_empty() {
        template_id.to_owned()
    } else {
        format!("{p}/{template_id}")
    }
}

pub fn manifest_key(store: &dyn ObjectStore, template_id: &str) -> String {
    format!("{}/{MANIFEST_OBJECT}", template_prefix(store, template_id))
}

pub fn archive_key(store: &dyn ObjectStore, template_id: &str) -> String {
    format!("{}/{ARCHIVE_OBJECT}", template_prefix(store, template_id))
}

pub fn leases_prefix(store: &dyn ObjectStore, template_id: &str) -> String {
    format!("{}/{LEASES_SEGMENT}/", template_prefix(store, template_id))
}

pub fn lease_key(store: &dyn ObjectStore, template_id: &str, lease_id: &str) -> String {
    format!("{}{lease_id}", leases_prefix(store, template_id))
}

pub fn template_ref(store: &dyn ObjectStore, template_id: &str) -> String {
    format!(
        "s3://{}/{}",
        store.bucket(),
        archive_key(store, template_id)
    )
}

/// Build the in-sandbox capture script that tars `paths` (excluding `node_modules`),
/// enforces `max_bytes`, and uploads to the presigned PUT URL.
pub fn build_capture_command(paths: &[String], presigned_put_url: &str, max_bytes: u64) -> String {
    let members = paths
        .iter()
        .map(|p| shell_quote(&archive_member(p)))
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "set -eu; tmp=$(mktemp /tmp/mol-tpl-XXXXXX.tar.gz); trap 'rm -f \"$tmp\"' EXIT; \
         tar_rc=0; tar --exclude='*/node_modules' --exclude='node_modules' -czf \"$tmp\" -C / -- {members} || tar_rc=$?; \
         if [ \"$tar_rc\" -ne 0 ] && [ \"$tar_rc\" -ne 1 ]; then exit {EXIT_TAR_FAILED}; fi; \
         sz=$(wc -c < \"$tmp\"); [ \"$sz\" -le {max_bytes} ] || exit {EXIT_ARCHIVE_TOO_LARGE}; \
         curl --fail-with-body -sS -X PUT -T \"$tmp\" {}",
        shell_quote(presigned_put_url)
    )
}

/// Build the hardened in-sandbox restore script that downloads the template archive,
/// extracts ONLY `capture_paths`, strips any setuid/setgid bits, and fails if any survive.
pub fn build_restore_command(paths: &[String], presigned_get_url: &str, max_bytes: u64) -> String {
    let members = paths
        .iter()
        .map(|p| shell_quote(&archive_member(p)))
        .collect::<Vec<_>>()
        .join(" ");
    let targets = paths
        .iter()
        .map(|p| shell_quote(p))
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "set -eu; tmp=$(mktemp /tmp/mol-restore-XXXXXX.tar.gz); trap 'rm -f \"$tmp\"' EXIT; \
         curl -fsS --max-filesize {max_bytes} -o \"$tmp\" {}; \
         sz=$(wc -c < \"$tmp\"); [ \"$sz\" -le {max_bytes} ] || exit {EXIT_ARCHIVE_TOO_LARGE}; \
         tar -xzf \"$tmp\" -C / --no-same-owner --no-same-permissions -- {members}; \
         find {targets} -perm /6000 -exec chmod a-s {{}} + 2>/dev/null || true; \
         if [ -n \"$(find {targets} -perm /6000 2>/dev/null)\" ]; then exit {EXIT_SETUID_SURVIVED}; fi",
        shell_quote(presigned_get_url)
    )
}

pub fn next_lease_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let seq = LEASE_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("lease-{nanos:x}-{seq:x}")
}

/// Count live restore leases for `template_id` and reap expired leases.
pub async fn has_live_restore_lease(
    store: &dyn ObjectStore,
    template_id: &str,
    transfer_timeout_ms: u64,
) -> Result<bool, SandboxError> {
    let cutoff =
        Utc::now() - chrono::Duration::milliseconds(transfer_timeout_ms as i64 + LEASE_GRACE_MS);
    let leases = store.list(&leases_prefix(store, template_id)).await?;
    let mut live = false;
    let mut stale = Vec::new();
    for lease in leases {
        let is_live = lease.last_modified.is_none_or(|ts| ts > cutoff);
        if is_live {
            live = true;
        } else {
            stale.push(lease.key);
        }
    }
    if !stale.is_empty() {
        let _ = store.remove(&stale).await;
    }
    Ok(live)
}

pub async fn commit_template_impl<F, Fut>(
    store: &dyn ObjectStore,
    opts: CommitTemplateOptions,
    presign_expiry_seconds: u64,
    max_archive_bytes: u64,
    run_capture: F,
) -> Result<SandboxTemplate, SandboxError>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Result<ExecResult, SandboxError>>,
{
    assert_template_id(&opts.template_id)?;
    let capture_paths = opts
        .capture_paths
        .filter(|paths| !paths.is_empty())
        .unwrap_or_else(|| vec!["/workspace".to_owned()]);
    for path in &capture_paths {
        assert_capture_path(path)?;
    }

    let arch_key = archive_key(store, &opts.template_id);
    let put_url = store.presign_put(&arch_key, presign_expiry_seconds).await?;
    let cmd = build_capture_command(&capture_paths, &put_url, max_archive_bytes);
    let exec_res = run_capture(cmd).await?;
    if exec_res.exit_code == EXIT_ARCHIVE_TOO_LARGE {
        return Err(SandboxError::InvalidConfiguration);
    }
    if exec_res.exit_code != 0 {
        return Err(SandboxError::ExecutionFailed(format!(
            "Fly template capture failed (exit {}): {}",
            exec_res.exit_code,
            exec_res.stderr.trim()
        )));
    }

    let head = store.head(&arch_key).await?.ok_or_else(|| {
        SandboxError::ExecutionFailed(format!(
            "Template archive '{}' was not found after upload.",
            arch_key
        ))
    })?;
    if head.size > max_archive_bytes {
        return Err(SandboxError::InvalidConfiguration);
    }

    let created_at = Utc::now();
    let manifest = TemplateManifest {
        schema: MANIFEST_SCHEMA,
        id: opts.template_id.clone(),
        capture_paths,
        created_at,
        size_bytes: head.size,
        label: opts.label.clone(),
    };
    let manifest_json =
        serde_json::to_string(&manifest).map_err(|_| SandboxError::InvalidConfiguration)?;
    store
        .put_text(
            &manifest_key(store, &opts.template_id),
            &manifest_json,
            "application/json",
        )
        .await?;

    Ok(SandboxTemplate {
        id: opts.template_id.clone(),
        template_ref: template_ref(store, &opts.template_id),
        created_at,
        size_bytes: Some(head.size),
        label: opts.label,
        in_use: false,
    })
}

pub async fn get_template_manifest(
    store: &dyn ObjectStore,
    template_id: &str,
) -> Result<Option<TemplateManifest>, SandboxError> {
    assert_template_id(template_id)?;
    let Some(raw) = store.get_text(&manifest_key(store, template_id)).await? else {
        return Ok(None);
    };
    let manifest: TemplateManifest = serde_json::from_str(&raw)
        .map_err(|_| SandboxError::ExecutionFailed("Invalid template manifest JSON".into()))?;
    if manifest.schema != MANIFEST_SCHEMA || manifest.id != template_id {
        return Err(SandboxError::ExecutionFailed(
            "Incompatible template manifest schema or ID mismatch".into(),
        ));
    }
    for path in &manifest.capture_paths {
        assert_capture_path(path)?;
    }
    Ok(Some(manifest))
}

pub async fn get_template_impl(
    store: &dyn ObjectStore,
    template_id: &str,
    transfer_timeout_ms: u64,
) -> Result<Option<SandboxTemplate>, SandboxError> {
    let Some(manifest) = get_template_manifest(store, template_id).await? else {
        return Ok(None);
    };
    let in_use = has_live_restore_lease(store, template_id, transfer_timeout_ms).await?;
    Ok(Some(SandboxTemplate {
        id: manifest.id,
        template_ref: template_ref(store, template_id),
        created_at: manifest.created_at,
        size_bytes: Some(manifest.size_bytes),
        label: manifest.label,
        in_use,
    }))
}

pub async fn list_templates_impl(
    store: &dyn ObjectStore,
    opts: Option<ListTemplatesOptions>,
    transfer_timeout_ms: u64,
) -> Result<Vec<SandboxTemplate>, SandboxError> {
    let root_prefix = {
        let p = store.prefix().trim_matches('/');
        if p.is_empty() {
            String::new()
        } else {
            format!("{p}/")
        }
    };
    let id_prefix = opts.as_ref().and_then(|o| o.id_prefix.as_deref());
    let objects = store.list(&root_prefix).await?;
    let mut templates = Vec::new();
    for obj in objects {
        let Some(rel) = obj.key.strip_prefix(&root_prefix) else {
            continue;
        };
        let Some(template_id) = rel.strip_suffix(&format!("/{MANIFEST_OBJECT}")) else {
            continue;
        };
        if template_id.contains('/') {
            continue;
        }
        if let Some(p) = id_prefix
            && !template_id.starts_with(p)
        {
            continue;
        }
        if let Ok(Some(tpl)) = get_template_impl(store, template_id, transfer_timeout_ms).await {
            templates.push(tpl);
        }
    }
    templates.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(templates)
}

pub async fn remove_template_impl(
    store: &dyn ObjectStore,
    template_id: &str,
    transfer_timeout_ms: u64,
) -> Result<(), SandboxError> {
    assert_template_id(template_id)?;
    if has_live_restore_lease(store, template_id, transfer_timeout_ms).await? {
        return Err(SandboxError::ExecutionFailed(format!(
            "Refusing to remove template '{template_id}': an active restore lease is in progress"
        )));
    }
    let prefix = format!("{}/", template_prefix(store, template_id));
    let objects = store.list(&prefix).await?;
    if objects.is_empty() {
        return Ok(());
    }
    let keys: Vec<String> = objects.into_iter().map(|o| o.key).collect();
    store.remove(&keys).await
}
