//! Typed Tauri v2 configuration, capability, and IPC bridge descriptor helpers.

use serde::{Deserialize, Serialize};

use crate::{DesktopError, security::DESKTOP_TOKEN_HEADER};

/// Default Tauri v2 JSON schema URL for `tauri.conf.json`.
pub const TAURI_CONFIG_SCHEMA: &str = "https://schema.tauri.app/config/2";

/// Default Tauri v2 capability JSON schema URL for `capabilities/default.json`.
pub const TAURI_CAPABILITY_SCHEMA: &str = "https://gen.schemas.tauri.app/schema/capability";

/// Default Content-Security-Policy allowing WebView requests only to self and loopback APIs.
pub const DEFAULT_DESKTOP_CSP: &str = "default-src 'self'; connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'";

/// Validate a reverse-DNS Tauri v2 bundle identifier (e.g. `dev.molecule.my-app`).
pub fn validate_bundle_identifier(identifier: &str) -> Result<&str, DesktopError> {
    let trimmed = identifier.trim();
    if trimmed.is_empty() || trimmed != identifier || trimmed.ends_with(".app") {
        return Err(DesktopError::InvalidIdentifier(identifier.to_owned()));
    }
    let segments: Vec<&str> = trimmed.split('.').collect();
    if segments.len() < 2
        || segments.iter().any(|segment| {
            segment.is_empty()
                || segment.starts_with('-')
                || segment.ends_with('-')
                || !segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
    {
        return Err(DesktopError::InvalidIdentifier(identifier.to_owned()));
    }
    Ok(trimmed)
}

/// Serializable runtime bridge descriptor returned from a Tauri v2 IPC command
/// (`#[tauri::command] fn desktop_bridge_info(...) -> DesktopBridgeInfo`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopBridgeInfo {
    pub base_url: String,
    pub api_url: String,
    pub health_url: String,
    pub port: u16,
    pub token_header: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desktop_token: Option<String>,
    pub data_dir: String,
    pub database_path: String,
}

impl DesktopBridgeInfo {
    /// Construct bridge metadata for a running loopback desktop server.
    #[must_use]
    pub fn new(
        port: u16,
        desktop_token: Option<String>,
        data_dir: String,
        database_path: String,
    ) -> Self {
        let base_url = format!("http://127.0.0.1:{port}");
        Self {
            api_url: format!("{base_url}/api"),
            health_url: format!("{base_url}/health"),
            base_url,
            port,
            token_header: DESKTOP_TOKEN_HEADER.to_owned(),
            desktop_token,
            data_dir,
            database_path,
        }
    }
}

/// Build section of a Tauri v2 `tauri.conf.json`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TauriBuildConfig {
    pub before_dev_command: String,
    pub dev_url: String,
    pub before_build_command: String,
    pub frontend_dist: String,
}

/// Window entry inside `app.windows` in a Tauri v2 `tauri.conf.json`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TauriWindowConfig {
    pub label: String,
    pub title: String,
    pub width: u32,
    pub height: u32,
    pub resizable: bool,
}

/// Security section inside `app.security` in a Tauri v2 `tauri.conf.json`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TauriSecurityConfig {
    pub csp: String,
}

/// Application section of a Tauri v2 `tauri.conf.json`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TauriAppConfig {
    pub windows: Vec<TauriWindowConfig>,
    pub security: TauriSecurityConfig,
}

/// Bundle section of a Tauri v2 `tauri.conf.json`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TauriBundleConfig {
    pub active: bool,
    pub targets: String,
    pub icon: Vec<String>,
}

/// Typed Tauri v2 `tauri.conf.json` helper for Molecule desktop apps.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TauriConfig {
    #[serde(rename = "$schema")]
    pub schema: String,
    pub product_name: String,
    pub version: String,
    pub identifier: String,
    pub build: TauriBuildConfig,
    pub app: TauriAppConfig,
    pub bundle: TauriBundleConfig,
}

impl TauriConfig {
    /// Construct a valid Molecule Tauri v2 configuration for an app name and bundle identifier.
    pub fn molecule_default(
        product_name: impl Into<String>,
        identifier: impl Into<String>,
    ) -> Result<Self, DesktopError> {
        let product_name = product_name.into();
        let identifier = identifier.into();
        validate_bundle_identifier(&identifier)?;
        Ok(Self {
            schema: TAURI_CONFIG_SCHEMA.to_owned(),
            product_name: product_name.clone(),
            version: "0.1.0".to_owned(),
            identifier,
            build: TauriBuildConfig {
                before_dev_command: "npm run dev:app".to_owned(),
                dev_url: "http://127.0.0.1:3000".to_owned(),
                before_build_command: "npm run build:app".to_owned(),
                frontend_dist: "../app/dist".to_owned(),
            },
            app: TauriAppConfig {
                windows: vec![TauriWindowConfig {
                    label: "main".to_owned(),
                    title: product_name,
                    width: 1200,
                    height: 800,
                    resizable: true,
                }],
                security: TauriSecurityConfig {
                    csp: DEFAULT_DESKTOP_CSP.to_owned(),
                },
            },
            bundle: TauriBundleConfig {
                active: true,
                targets: "all".to_owned(),
                icon: vec![
                    "icons/32x32.png".to_owned(),
                    "icons/128x128.png".to_owned(),
                    "icons/icon.png".to_owned(),
                ],
            },
        })
    }
}

/// Typed Tauri v2 capability manifest (`src-tauri/capabilities/default.json`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TauriCapability {
    #[serde(rename = "$schema")]
    pub schema: String,
    pub identifier: String,
    pub description: String,
    pub windows: Vec<String>,
    pub permissions: Vec<String>,
}

impl Default for TauriCapability {
    fn default() -> Self {
        Self {
            schema: TAURI_CAPABILITY_SCHEMA.to_owned(),
            identifier: "default".to_owned(),
            description: "Default capability for the main Molecule desktop window.".to_owned(),
            windows: vec!["main".to_owned()],
            permissions: vec!["core:default".to_owned()],
        }
    }
}
