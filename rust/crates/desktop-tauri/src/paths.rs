//! Cross-platform private application data directory and session secret resolution.

use std::{
    io,
    path::{Path, PathBuf},
};

use crate::DesktopError;

/// Target desktop operating system for platform-native data directory resolution.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TargetOs {
    Linux,
    MacOs,
    Windows,
}

impl TargetOs {
    /// Detect the current host operating system at compile time.
    #[must_use]
    pub const fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::MacOs
        } else if cfg!(target_os = "windows") {
            Self::Windows
        } else {
            Self::Linux
        }
    }
}

/// Validate that an application directory name is a single safe filesystem segment.
pub fn validate_app_dir_name(name: &str) -> Result<&str, DesktopError> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains(['/', '\\', '\0'])
    {
        return Err(DesktopError::InvalidAppDirectory(name.to_owned()));
    }
    Ok(trimmed)
}

/// Resolve the local desktop application data directory for the current host OS.
///
/// - Linux: `$XDG_DATA_HOME/<app_dir_name>` (if absolute), else `$HOME/.local/share/<app_dir_name>`
/// - macOS: `$HOME/Library/Application Support/<app_dir_name>`
/// - Windows: `%APPDATA%\<app_dir_name>`, else `%USERPROFILE%\AppData\Roaming\<app_dir_name>`
pub fn resolve_data_dir(app_dir_name: &str) -> Result<PathBuf, DesktopError> {
    resolve_data_dir_for(
        TargetOs::current(),
        |key| std::env::var(key).ok(),
        app_dir_name,
    )
}

/// Pure, testable variant of [`resolve_data_dir`] using an explicit OS and environment lookup.
pub fn resolve_data_dir_for(
    os: TargetOs,
    env: impl Fn(&str) -> Option<String>,
    app_dir_name: &str,
) -> Result<PathBuf, DesktopError> {
    let segment = validate_app_dir_name(app_dir_name)?;
    let non_empty = |key: &str| {
        env(key)
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    };
    let base = match os {
        TargetOs::Linux => {
            if let Some(xdg) = non_empty("XDG_DATA_HOME").filter(|value| value.starts_with('/')) {
                PathBuf::from(xdg)
            } else if let Some(home) = non_empty("HOME") {
                PathBuf::from(home).join(".local").join("share")
            } else {
                return Err(DesktopError::MissingHomeDirectory);
            }
        }
        TargetOs::MacOs => {
            let home = non_empty("HOME").ok_or(DesktopError::MissingHomeDirectory)?;
            PathBuf::from(home)
                .join("Library")
                .join("Application Support")
        }
        TargetOs::Windows => {
            if let Some(appdata) = non_empty("APPDATA") {
                PathBuf::from(appdata)
            } else if let Some(profile) = non_empty("USERPROFILE") {
                PathBuf::from(profile).join("AppData").join("Roaming")
            } else {
                return Err(DesktopError::MissingHomeDirectory);
            }
        }
    };
    Ok(base.join(segment))
}

/// Create `path` (and missing parents) and restrict directory permissions to owner-only on Unix.
pub fn ensure_private_dir(path: &Path) -> io::Result<()> {
    std::fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Generate 32 cryptographically random bytes encoded as 64 lowercase hexadecimal characters.
pub fn generate_random_hex_key() -> Result<String, DesktopError> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| DesktopError::RandomSourceUnavailable)?;
    Ok(hex::encode(bytes))
}

/// Load a persistent HS256 JWT signing secret from `<data_dir>/.session-key`, or create one with
/// owner-only (`0o600`) permissions on Unix.
pub fn load_or_create_session_key(data_dir: &Path) -> Result<String, DesktopError> {
    ensure_private_dir(data_dir).map_err(DesktopError::Io)?;
    let key_path = data_dir.join(".session-key");
    match std::fs::read_to_string(&key_path) {
        Ok(existing) => {
            let trimmed = existing.trim();
            if trimmed.len() >= 32 {
                return Ok(trimmed.to_owned());
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(DesktopError::Io(error)),
    }
    let key = generate_random_hex_key()?;
    write_private_file(&key_path, key.as_bytes()).map_err(DesktopError::Io)?;
    Ok(key)
}

fn write_private_file(path: &Path, content: &[u8]) -> io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(content)?;
    file.sync_all()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}
