//! Sandbox identifiers, Fly app naming, volume naming, and Machine-state mapping.

use molecule_api::code_sandbox::{SandboxError, Status};

use crate::utilities::sha256_hex;

/// Separator between app name and Machine ID in a composite Fly sandbox ID.
pub const ID_SEPARATOR: char = ':';

/// Builds the opaque composite sandbox ID `<app>:<machineId>`.
pub fn to_sandbox_id(app: &str, machine_id: &str) -> String {
    format!("{app}{ID_SEPARATOR}{machine_id}")
}

/// Splits a composite sandbox ID back into `(app, machine_id)`.
pub fn parse_sandbox_id(id: &str) -> Result<(&str, &str), SandboxError> {
    let Some((app, machine_id)) = id.split_once(ID_SEPARATOR) else {
        return Err(SandboxError::InvalidConfiguration);
    };
    if app.is_empty() || machine_id.is_empty() {
        return Err(SandboxError::InvalidConfiguration);
    }
    Ok((app, machine_id))
}

fn sanitize_app_name_part(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut last_dash = true;
    for byte in value.bytes() {
        let lower = byte.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() {
            out.push(lower as char);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

/// Prefix normalization shared by per-project app naming and fleet discovery.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AppNameNamespace {
    pub prefix: String,
    pub hashed_prefix: String,
    pub search_prefixes: Vec<String>,
}

/// Derives the normalized app-name namespace for a configured prefix.
pub fn app_name_namespace(prefix: &str) -> AppNameNamespace {
    let sanitized = sanitize_app_name_part(prefix);
    let safe_prefix = if sanitized.is_empty() {
        "mol-sandbox".to_owned()
    } else {
        sanitized
    };
    let hashed_prefix = safe_prefix[..safe_prefix.len().min(42)]
        .trim_end_matches('-')
        .to_owned();
    let mut search_prefixes = vec![format!("{safe_prefix}-")];
    let hashed_search = format!("{hashed_prefix}-");
    if hashed_search != search_prefixes[0] {
        search_prefixes.push(hashed_search);
    }
    AppNameNamespace {
        prefix: safe_prefix,
        hashed_prefix,
        search_prefixes,
    }
}

/// Derives the collision-free, DNS-safe Fly app name (<= 63 chars) for a project ID.
pub fn app_name_for_project(prefix: &str, project_id: &str) -> Result<String, SandboxError> {
    let namespace = app_name_namespace(prefix);
    let safe_project = sanitize_app_name_part(project_id);
    if safe_project.is_empty() {
        return Err(SandboxError::InvalidConfiguration);
    }
    let readable = format!("{}-{safe_project}", namespace.prefix);
    if readable.len() <= 63 {
        return Ok(readable);
    }
    let mut input = Vec::with_capacity(prefix.len() + 1 + project_id.len());
    input.extend_from_slice(prefix.as_bytes());
    input.push(0);
    input.extend_from_slice(project_id.as_bytes());
    let digest = sha256_hex(&input);
    Ok(format!("{}-{}", namespace.hashed_prefix, &digest[..20]))
}

/// Derives the sanitized Fly volume name (<= 30 chars, `[a-z0-9_]`) for a logical workspace name.
pub fn workspace_volume_name(name: &str) -> String {
    let sanitized: String = name
        .bytes()
        .map(|b| {
            let lower = b.to_ascii_lowercase();
            if lower.is_ascii_lowercase() || lower.is_ascii_digit() || lower == b'_' {
                lower as char
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.len() <= 30 {
        return sanitized;
    }
    let digest = sha256_hex(name.as_bytes());
    format!("{}_{}", &sanitized[..17], &digest[..12])
}

/// Maps a Fly Machine state string onto the core sandbox [`Status`].
pub fn map_machine_state(state: &str) -> Status {
    match state {
        "started" => Status::Running,
        "suspended" | "suspending" => Status::Sleeping,
        "creating" | "starting" | "restarting" | "updating" | "replacing" | "migrated" => {
            Status::Creating
        }
        _ => Status::Stopped,
    }
}

/// Returns whether a Fly Machine state indicates an error (`failed` or `launch_failed`).
pub fn is_failed_state(state: &str) -> bool {
    matches!(state, "failed" | "launch_failed")
}

/// Returns whether a Fly Machine state indicates the Machine is up or warming up.
pub fn is_machine_warming_up(state: Option<&str>) -> bool {
    matches!(state, Some("started" | "starting" | "replacing"))
}
