use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
};

use crate::{
    Error, Git, Options, Repository, RestoreHead, discover_blocking, validate_bundle_source,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ArchivedRepository {
    pub repository: PathBuf,
    pub bundle: PathBuf,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MismatchKind {
    EnumerationIncomplete,
    UnverifiableRepository,
    UnarchivedRepository,
    UnrestorableBundle,
    Head,
    Reference,
    Content,
    UnattestableContent,
    UncommittedWork,
}

impl MismatchKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::EnumerationIncomplete => "enumeration-incomplete",
            Self::UnverifiableRepository => "unverifiable-repo",
            Self::UnarchivedRepository => "unarchived-repo",
            Self::UnrestorableBundle => "bundle-unrestorable",
            Self::Head => "head-mismatch",
            Self::Reference => "ref-mismatch",
            Self::Content => "content-mismatch",
            Self::UnattestableContent => "unattestable-content",
            Self::UncommittedWork => "uncommitted-work",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReconstructionMismatch {
    pub kind: MismatchKind,
    pub path: PathBuf,
}

#[derive(Default, Debug, Eq, PartialEq)]
pub struct ReconstructionReport {
    pub checked_repositories: usize,
    pub mismatches: Vec<ReconstructionMismatch>,
}

impl ReconstructionReport {
    pub fn is_complete(&self) -> bool {
        self.mismatches.is_empty()
    }

    fn add(&mut self, kind: MismatchKind, path: &Path) {
        self.mismatches.push(ReconstructionMismatch {
            kind,
            path: path.to_path_buf(),
        });
    }
}

struct RepositoryFacts {
    head: Option<String>,
    branch: Option<String>,
    references: Vec<u8>,
    index: Vec<u8>,
    dirty: bool,
    unattestable: Vec<PathBuf>,
}

impl Git {
    /// Restore each bundle into an owned temporary directory and compare it to the workspace.
    /// The result is an inspection only. The source repositories remain read-only.
    pub async fn verify_workspace_reconstruction(
        &self,
        workspace: &Path,
        archives: &[ArchivedRepository],
    ) -> Result<ReconstructionReport, Error> {
        let root = fs::canonicalize(workspace).map_err(|_| Error::InvalidWorkspace)?;
        let discovery_root = root.clone();
        let found = tokio::task::spawn_blocking(move || {
            discover_blocking(
                &discovery_root,
                Options {
                    skip_dirs: HashSet::new(),
                    max_depth: usize::MAX,
                },
                true,
            )
        })
        .await
        .map_err(|_| Error::Unavailable)??;
        let scratch = tempfile::Builder::new()
            .prefix("rust-git-reconstruction-")
            .tempdir()
            .map_err(|_| Error::Unavailable)?;
        if fs::canonicalize(scratch.path())
            .map_err(|_| Error::Unavailable)?
            .starts_with(&root)
        {
            return Err(Error::UnsafeMetadata);
        }
        let mut report = ReconstructionReport::default();
        for (path, _) in found.unreadable {
            report.add(MismatchKind::EnumerationIncomplete, &path);
        }
        let repositories: BTreeMap<_, _> = found
            .repositories
            .into_iter()
            .map(|repo| (repo.path.clone(), repo))
            .collect();
        let mut covered = HashSet::new();
        for (number, archive) in archives.iter().enumerate() {
            let path = &archive.repository;
            if !relative_repository(path) || !covered.insert(path.clone()) {
                report.add(MismatchKind::UnverifiableRepository, path);
                continue;
            }
            let Some(live) = repositories.get(path) else {
                report.add(MismatchKind::EnumerationIncomplete, path);
                continue;
            };
            let Ok(source) = self.repository_facts(live, true).await else {
                report.add(MismatchKind::UnverifiableRepository, path);
                continue;
            };
            self.verify_reconstructed_repository(
                live,
                source,
                &archive.bundle,
                scratch.path().join(number.to_string()),
                &mut report,
            )
            .await;
        }
        for (path, repo) in repositories {
            if !covered.contains(&path) && !self.provably_empty(&repo).await {
                report.add(MismatchKind::UnarchivedRepository, &path);
            }
        }
        Ok(report)
    }

    async fn verify_reconstructed_repository(
        &self,
        live: &Repository,
        source: RepositoryFacts,
        bundle: &Path,
        destination: PathBuf,
        report: &mut ReconstructionReport,
    ) {
        let path = &live.path;
        let choice = source
            .branch
            .clone()
            .map_or(RestoreHead::Detached, RestoreHead::Branch);
        if self
            .restore_repo(bundle, &destination, choice)
            .await
            .is_err()
        {
            report.add(MismatchKind::UnrestorableBundle, path);
            return;
        }
        let restored = Repository {
            path: path.clone(),
            git_directory: destination.join(".git"),
            directory: destination,
            bare: false,
        };
        let Ok(restored) = self.repository_facts(&restored, false).await else {
            report.add(MismatchKind::UnrestorableBundle, path);
            return;
        };
        report.checked_repositories += 1;
        if source.head != restored.head || source.branch != restored.branch {
            report.add(MismatchKind::Head, path);
        }
        if source.references != restored.references {
            report.add(MismatchKind::Reference, path);
        }
        if !live.bare && source.index != restored.index {
            report.add(MismatchKind::Content, path);
        }
        for hidden in &source.unattestable {
            let hidden = if path == Path::new(".") {
                hidden.clone()
            } else {
                path.join(hidden)
            };
            report.add(MismatchKind::UnattestableContent, &hidden);
        }
        if source.dirty {
            report.add(MismatchKind::UncommittedWork, path);
        }
    }

    async fn repository_facts(
        &self,
        repo: &Repository,
        inspect_worktree: bool,
    ) -> Result<RepositoryFacts, Error> {
        validate_bundle_source(repo)?;
        let branch = self
            .optional_line(repo, &["symbolic-ref", "-q", "HEAD"])
            .await?;
        let head = self
            .optional_line(repo, &["rev-parse", "--verify", "-q", "HEAD"])
            .await?;
        if branch.is_none() && head.is_none() {
            return Err(Error::InvalidRepository);
        }
        let references = self
            .required_output(repo, &["for-each-ref", "--format=%(refname) %(objectname)"])
            .await?;
        let (index, dirty, unattestable) = if repo.bare {
            let configured = self
                .optional_line(repo, &["config", "--local", "--get", "core.worktree"])
                .await?;
            (
                Vec::new(),
                false,
                configured.into_iter().map(|_| PathBuf::from(".")).collect(),
            )
        } else {
            let index = self
                .required_output(repo, &["ls-files", "--stage", "-z"])
                .await?;
            let mut hidden = Vec::new();
            let mut dirty = false;
            if inspect_worktree {
                self.require_safe_worktree_config(repo).await?;
                let tracked = self
                    .required_output(repo, &["ls-files", "-v", "-z"])
                    .await?;
                for record in tracked
                    .split(|byte| *byte == 0)
                    .filter(|entry| !entry.is_empty())
                {
                    if record.len() < 3 || record[1] != b' ' {
                        return Err(Error::InvalidRepository);
                    }
                    if record[0] == b'S' || record[0].is_ascii_lowercase() {
                        let path =
                            std::str::from_utf8(&record[2..]).map_err(|_| Error::UnsafeMetadata)?;
                        hidden.push(PathBuf::from(path));
                    }
                }
                dirty = !self
                    .required_output(
                        repo,
                        &[
                            "--no-optional-locks",
                            "-c",
                            "core.attributesFile=/dev/null",
                            "-c",
                            "core.excludesFile=/dev/null",
                            "-c",
                            "core.fileMode=true",
                            "status",
                            "--porcelain=v1",
                            "-z",
                            "--untracked-files=all",
                            "--ignore-submodules=all",
                        ],
                    )
                    .await?
                    .is_empty();
            }
            (index, dirty, hidden)
        };
        Ok(RepositoryFacts {
            head,
            branch,
            references,
            index,
            dirty,
            unattestable,
        })
    }

    async fn require_safe_worktree_config(&self, repo: &Repository) -> Result<(), Error> {
        let names = self
            .required_output(
                repo,
                &[
                    "config",
                    "--local",
                    "--no-includes",
                    "--name-only",
                    "--null",
                    "--list",
                ],
            )
            .await?;
        if names
            .split(|byte| *byte == 0)
            .any(|name| name.starts_with(b"filter.") || name == b"extensions.worktreeconfig")
        {
            return Err(Error::UnsafeMetadata);
        }
        Ok(())
    }

    async fn optional_line(
        &self,
        repo: &Repository,
        args: &[&str],
    ) -> Result<Option<String>, Error> {
        let result = self.run(repo, args, None).await?;
        if !result.success && result.output.is_empty() {
            return Ok(None);
        }
        if !result.success {
            return Err(Error::InvalidRepository);
        }
        let output = String::from_utf8(result.output).map_err(|_| Error::UnsafeMetadata)?;
        let line = output.trim_end_matches(['\n', '\r']);
        if line.is_empty() || line.contains(['\0', '\r', '\n']) {
            return Err(Error::UnsafeMetadata);
        }
        Ok(Some(line.to_owned()))
    }

    async fn required_output(&self, repo: &Repository, args: &[&str]) -> Result<Vec<u8>, Error> {
        let result = self.run(repo, args, None).await?;
        result
            .success
            .then_some(result.output)
            .ok_or(Error::InvalidRepository)
    }

    async fn provably_empty(&self, repo: &Repository) -> bool {
        let empty = self.repository_facts(repo, true).await.is_ok_and(|facts| {
            facts.head.is_none()
                && facts.references.is_empty()
                && facts.index.is_empty()
                && !facts.dirty
                && facts.unattestable.is_empty()
        });
        empty
            && self
                .required_output(repo, &["count-objects", "-v"])
                .await
                .is_ok_and(|summary| {
                    let lines: Vec<_> = summary.split(|byte| *byte == b'\n').collect();
                    lines.contains(&b"count: 0".as_slice())
                        && lines.contains(&b"in-pack: 0".as_slice())
                })
    }
}

fn relative_repository(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && path
            .components()
            .all(|part| matches!(part, Component::CurDir | Component::Normal(_)))
}
