use std::{
    ffi::OsString,
    fs,
    path::{Component, Path, PathBuf},
};

use url::Url;

use crate::{Git, Repository, validate_bundle_source};

impl Git {
    /// Determine whether an independent remote currently advertises this repository's HEAD.
    /// A missing, inaccessible, or workspace-local remote cannot prove that HEAD is backed up.
    pub async fn head_on_remote(&self, repo: &Repository, remote: &str, workspace: &Path) -> bool {
        let Some(workspace) = resolve_workspace(workspace, &repo.directory) else {
            return false;
        };
        if remote.is_empty()
            || remote.bytes().any(|byte| byte.is_ascii_control())
            || validate_bundle_source(repo).is_err()
        {
            return false;
        }
        let Ok(head) = self
            .run(repo, &["rev-parse", "--verify", "HEAD"], None)
            .await
        else {
            return false;
        };
        if !head.success {
            return false;
        }
        let Ok(head) = String::from_utf8(head.output) else {
            return false;
        };
        let head = head.trim_end_matches(['\n', '\r']);
        if !matches!(head.len(), 40 | 64) || !head.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return false;
        }
        let Ok(expanded) = self
            .run(repo, &["ls-remote", "--get-url", "--", remote], None)
            .await
        else {
            return false;
        };
        if !expanded.success {
            return false;
        }
        let Ok(expanded) = String::from_utf8(expanded.output) else {
            return false;
        };
        let Some((target, protocol)) = remote_target(
            expanded.strip_suffix('\n').unwrap_or(&expanded),
            &repo.directory,
            &workspace,
        ) else {
            return false;
        };

        // Use the canonical target without applying the source repository's config a second time.
        let Ok(scratch) = tempfile::Builder::new()
            .prefix("rust-git-remote-")
            .tempdir()
        else {
            return false;
        };
        let mut command = self.command(scratch.path());
        command
            .env("GIT_ALLOW_PROTOCOL", protocol)
            .env(
                "GIT_SSH_COMMAND",
                "/usr/bin/ssh -F /dev/null -o BatchMode=yes",
            )
            .env("GIT_CONFIG_COUNT", "1")
            .env("GIT_CONFIG_KEY_0", "http.followRedirects")
            .env("GIT_CONFIG_VALUE_0", "false")
            .args(["ls-remote", "--heads", "--tags", "--"])
            .arg(target);
        self.run_command(command).await.is_ok_and(|result| {
            result.success
                && result.output.split(|byte| *byte == b'\n').any(|line| {
                    line.iter()
                        .position(|byte| *byte == b'\t')
                        .is_some_and(|tab| &line[..tab] == head.as_bytes())
                })
        })
    }
}

fn resolve_workspace(workspace: &Path, repository: &Path) -> Option<PathBuf> {
    if !workspace.is_absolute() {
        return None;
    }
    let root = fs::canonicalize(workspace).ok()?;
    repository.starts_with(&root).then_some(root)
}

fn remote_target(
    value: &str,
    directory: &Path,
    workspace: &Path,
) -> Option<(OsString, &'static str)> {
    if value.is_empty() || value.bytes().any(|byte| byte.is_ascii_control()) {
        return None;
    }
    if value.contains("://") {
        let url = Url::parse(value).ok()?;
        if url.scheme() == "file" {
            return local_target(url.to_file_path().ok()?, directory, workspace);
        }
        if url.password().is_some() || url.host_str().is_none() {
            return None;
        }
        let protocol = match url.scheme() {
            "https" if url.username().is_empty() => "https",
            "ssh" => "ssh",
            "git" if url.username().is_empty() => "git",
            _ => return None,
        };
        return Some((value.into(), protocol));
    }
    if let Some((host, path)) = value.split_once(':')
        && !host.contains('/')
    {
        if host.is_empty()
            || host.starts_with('-')
            || path.is_empty()
            || !host
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-.@_".contains(&byte))
        {
            return None;
        }
        return Some((value.into(), "ssh"));
    }
    local_target(PathBuf::from(value), directory, workspace)
}

fn local_target(
    candidate: PathBuf,
    directory: &Path,
    workspace: &Path,
) -> Option<(OsString, &'static str)> {
    let candidate = directory.join(candidate);
    if lexical_path(&candidate).starts_with(workspace) {
        return None;
    }
    let canonical = fs::canonicalize(candidate).ok()?;
    (!canonical.starts_with(workspace)).then(|| (canonical.into_os_string(), "file"))
}

fn lexical_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                normalized.pop();
            }
            Component::CurDir => {}
            _ => normalized.push(component),
        }
    }
    normalized
}
