use std::{
    fs, io,
    path::{Path, PathBuf},
};

use crate::{
    Error, Git, Options, Repository, Unreadable, discover_blocking, parse_porcelain_z,
    validate_bundle_source,
};

const FALLBACK_AUTHOR_NAME: &str = "molecule.dev archiver";
const FALLBACK_AUTHOR_EMAIL: &str = "archiver@molecule.dev";

const IN_PROGRESS_ENTRIES: &[&str] = &[
    "MERGE_HEAD",
    "REBASE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "CHERRY_PICK_HEAD",
    "BISECT_LOG",
];

/// A configured Git remote on a discovered repository.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GitRemote {
    pub name: String,
    pub url: String,
}

/// Git-level facts about a discovered repository, matching `@molecule/api-git-workspace`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RepoDescription {
    pub path: PathBuf,
    pub head_sha: Option<String>,
    pub branch: Option<String>,
    pub remotes: Vec<GitRemote>,
    pub bare: bool,
    pub dirty: bool,
    pub head_on_remote_tracking_ref: bool,
    pub remotes_containing_head: Vec<String>,
    pub repository: Repository,
}

/// Complete workspace discovery result with Git-level repository metadata.
#[derive(Default, Debug, Eq, PartialEq)]
pub struct DescribedDiscovery {
    pub repositories: Vec<RepoDescription>,
    pub unreadable: Vec<(PathBuf, Unreadable)>,
}

impl Git {
    /// Discover repositories and describe each one with Git metadata (HEAD, branch, remotes, dirty).
    pub async fn discover_repos(
        &self,
        root: &Path,
        options: Options,
    ) -> Result<DescribedDiscovery, Error> {
        let root_buf = root.to_path_buf();
        let found =
            tokio::task::spawn_blocking(move || discover_blocking(&root_buf, options, false))
                .await
                .map_err(|_| Error::Unavailable)??;
        let mut result = DescribedDiscovery {
            repositories: Vec::with_capacity(found.repositories.len()),
            unreadable: found.unreadable,
        };
        for repo in found.repositories {
            match self.describe_repo(&repo).await {
                Ok(described) => result.repositories.push(described),
                Err(_) => result.unreadable.push((repo.path, Unreadable::Metadata)),
            }
        }
        result.repositories.sort_by(|a, b| a.path.cmp(&b.path));
        result.unreadable.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(result)
    }

    /// Collect HEAD, branch, remotes, dirty state, and cached remote-tracking containment.
    pub async fn describe_repo(&self, repo: &Repository) -> Result<RepoDescription, Error> {
        validate_bundle_source(repo)?;
        let head = self
            .run(repo, &["rev-parse", "--verify", "HEAD"], None)
            .await?;
        let head_sha = if head.success {
            let text = String::from_utf8(head.output).map_err(|_| Error::InvalidRepository)?;
            let trimmed = text.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        } else {
            None
        };

        let symbolic = self
            .run(repo, &["symbolic-ref", "--quiet", "--short", "HEAD"], None)
            .await?;
        let branch = if symbolic.success {
            let text = String::from_utf8(symbolic.output).map_err(|_| Error::InvalidRepository)?;
            let trimmed = text.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        } else {
            None
        };

        let remote_output = self.run(repo, &["remote", "-v"], None).await?;
        if !remote_output.success {
            return Err(Error::InvalidRepository);
        }
        let remote_text =
            String::from_utf8(remote_output.output).map_err(|_| Error::InvalidRepository)?;
        let remotes = parse_remotes(&remote_text);

        let dirty = if repo.bare {
            false
        } else {
            let overrides = self.filter_overrides_for(repo).await?;
            let mut args = Vec::with_capacity(overrides.len() + 4);
            args.extend(overrides.iter().map(String::as_str));
            args.extend(["status", "--porcelain", "-z", "--untracked-files=all"]);
            let status = self.run(repo, &args, None).await?;
            if !status.success {
                return Err(Error::InvalidRepository);
            }
            let text = String::from_utf8(status.output).map_err(|_| Error::InvalidRepository)?;
            !parse_porcelain_z(&text).is_empty()
        };

        let mut remotes_containing_head = Vec::new();
        if let Some(sha) = &head_sha {
            for remote in &remotes {
                let prefix = format!("refs/remotes/{}/", remote.name);
                let contained = self
                    .run(
                        repo,
                        &[
                            "for-each-ref",
                            "--contains",
                            sha,
                            "--count=1",
                            "--format=%(refname)",
                            &prefix,
                        ],
                        None,
                    )
                    .await?;
                if !contained.success {
                    return Err(Error::InvalidRepository);
                }
                if !contained
                    .output
                    .iter()
                    .all(|byte| byte.is_ascii_whitespace())
                {
                    remotes_containing_head.push(remote.name.clone());
                }
            }
        }

        let head_on_remote_tracking_ref = !remotes_containing_head.is_empty();
        Ok(RepoDescription {
            path: repo.path.clone(),
            head_sha,
            branch,
            remotes,
            bare: repo.bare,
            dirty,
            head_on_remote_tracking_ref,
            remotes_containing_head,
            repository: repo.clone(),
        })
    }

    /// Stage and commit uncommitted work so archival cannot lose it.
    ///
    /// Refuses empty messages, bare repositories, and repositories mid-operation
    /// (merge, rebase, cherry-pick, am, bisect). Neutralizes hooks and content filters
    /// unconditionally before reading or modifying the working tree.
    pub async fn checkpoint_repo(
        &self,
        repo: &Repository,
        message: &str,
    ) -> Result<Option<String>, Error> {
        if message.trim().is_empty() {
            return Err(Error::EmptyMessage);
        }
        if repo.bare {
            return Err(Error::BareRepository);
        }
        validate_bundle_source(repo)?;
        self.assert_no_operation_in_progress(repo).await?;

        let overrides = self.filter_overrides_for(repo).await?;

        let mut status_args = Vec::with_capacity(overrides.len() + 4);
        status_args.extend(overrides.iter().map(String::as_str));
        status_args.extend(["status", "--porcelain", "-z", "--untracked-files=all"]);
        let status = self.run(repo, &status_args, None).await?;
        if !status.success {
            return Err(Error::InvalidRepository);
        }
        let status_text = String::from_utf8(status.output).map_err(|_| Error::InvalidRepository)?;
        if parse_porcelain_z(&status_text).is_empty() {
            return Ok(None);
        }

        let mut add_args = Vec::with_capacity(overrides.len() + 2);
        add_args.extend(overrides.iter().map(String::as_str));
        add_args.extend(["add", "-A"]);
        let added = self.run(repo, &add_args, None).await?;
        if !added.success {
            return Err(Error::Unavailable);
        }

        let mut diff_args = Vec::with_capacity(overrides.len() + 3);
        diff_args.extend(overrides.iter().map(String::as_str));
        diff_args.extend(["diff", "--cached", "--quiet"]);
        let staged = self.run(repo, &diff_args, None).await?;
        if staged.success {
            return Ok(None);
        }
        if staged.exit_code.is_some_and(|code| code > 1) {
            return Err(Error::Unavailable);
        }

        let user_name = self.read_config(repo, "user.name").await?;
        let user_email = self.read_config(repo, "user.email").await?;
        let mut commit_owned: Vec<String> = Vec::with_capacity(overrides.len() + 10);
        commit_owned.extend(overrides);
        if user_name.is_empty() {
            commit_owned.push("-c".into());
            commit_owned.push(format!("user.name={FALLBACK_AUTHOR_NAME}"));
        }
        if user_email.is_empty() {
            commit_owned.push("-c".into());
            commit_owned.push(format!("user.email={FALLBACK_AUTHOR_EMAIL}"));
        }
        let mut commit_args: Vec<&str> = commit_owned.iter().map(String::as_str).collect();
        commit_args.extend(["commit", "--no-verify", "--no-gpg-sign", "-m", message]);
        let committed = self.run(repo, &commit_args, None).await?;
        if !committed.success {
            return Err(Error::Unavailable);
        }

        let head = self
            .run(repo, &["rev-parse", "--verify", "HEAD"], None)
            .await?;
        if !head.success {
            return Err(Error::Unavailable);
        }
        let sha = String::from_utf8(head.output)
            .map_err(|_| Error::Unavailable)?
            .trim()
            .to_owned();
        Ok(Some(sha))
    }

    pub(crate) async fn filter_overrides_for(
        &self,
        repo: &Repository,
    ) -> Result<Vec<String>, Error> {
        let drivers = self.configured_filter_drivers(repo).await?;
        Ok(filter_overrides(&drivers))
    }

    async fn configured_filter_drivers(&self, repo: &Repository) -> Result<Vec<String>, Error> {
        let result = self
            .run(
                repo,
                &[
                    "config",
                    "--name-only",
                    "--get-regexp",
                    r"^filter\..*\.(clean|smudge|process|required)$",
                ],
                None,
            )
            .await?;
        if !result.success {
            return Ok(Vec::new());
        }
        let text = String::from_utf8(result.output).map_err(|_| Error::InvalidRepository)?;
        let mut drivers = Vec::new();
        for line in text.lines() {
            let key = line.trim();
            if let Some(rest) = key.strip_prefix("filter.")
                && let Some((driver, _)) = rest.rsplit_once('.')
                && !driver.is_empty()
                && !drivers.iter().any(|existing| existing == driver)
            {
                drivers.push(driver.to_owned());
            }
        }
        Ok(drivers)
    }

    async fn read_config(&self, repo: &Repository, key: &str) -> Result<String, Error> {
        let result = self.run(repo, &["config", "--get", key], None).await?;
        if !result.success {
            return Ok(String::new());
        }
        Ok(String::from_utf8(result.output)
            .map_err(|_| Error::InvalidRepository)?
            .trim()
            .to_owned())
    }

    async fn assert_no_operation_in_progress(&self, repo: &Repository) -> Result<(), Error> {
        let mut args = Vec::with_capacity(1 + IN_PROGRESS_ENTRIES.len() * 2);
        args.push("rev-parse");
        for entry in IN_PROGRESS_ENTRIES {
            args.push("--git-path");
            args.push(entry);
        }
        let result = self.run(repo, &args, None).await?;
        if !result.success {
            return Err(Error::InvalidRepository);
        }
        let text = String::from_utf8(result.output).map_err(|_| Error::InvalidRepository)?;
        let paths: Vec<&str> = text
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect();
        if paths.len() != IN_PROGRESS_ENTRIES.len() {
            return Err(Error::InvalidRepository);
        }
        for path in paths {
            let state_path = repo.directory.join(path);
            match fs::metadata(&state_path) {
                Ok(_) => return Err(Error::OperationInProgress),
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                    ) => {}
                Err(_) => return Err(Error::Unavailable),
            }
        }
        Ok(())
    }
}

pub(crate) fn filter_overrides(drivers: &[String]) -> Vec<String> {
    let mut args = Vec::with_capacity(drivers.len() * 8);
    for driver in drivers {
        args.push("-c".into());
        args.push(format!("filter.{driver}.process="));
        args.push("-c".into());
        args.push(format!("filter.{driver}.clean="));
        args.push("-c".into());
        args.push(format!("filter.{driver}.smudge="));
        args.push("-c".into());
        args.push(format!("filter.{driver}.required=false"));
    }
    args
}

pub(crate) fn parse_remotes(stdout: &str) -> Vec<GitRemote> {
    let mut remotes: Vec<GitRemote> = Vec::new();
    for line in stdout.lines() {
        let Some((name, rest)) = line.split_once('\t') else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let rest = rest.trim_end();
        let url = rest
            .strip_suffix("(fetch)")
            .or_else(|| rest.strip_suffix("(push)"))
            .map(str::trim_end)
            .unwrap_or(rest);
        if !url.is_empty() && !remotes.iter().any(|existing| existing.name == name) {
            remotes.push(GitRemote {
                name: name.to_owned(),
                url: url.to_owned(),
            });
        }
    }
    remotes
}
