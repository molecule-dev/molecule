//! Discover Git repositories and archive their committed refs in verified bundles.

mod checkpoint;
mod remote;
mod restore;
mod verify;

use std::{
    collections::{HashSet, VecDeque},
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use tokio::{io::AsyncReadExt, process::Command, time::timeout};

pub use checkpoint::{DescribedDiscovery, GitRemote, RepoDescription};
pub use restore::RestoreHead;
pub use verify::{ArchivedRepository, MismatchKind, ReconstructionMismatch, ReconstructionReport};

pub const DEFAULT_SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".pnpm-store",
    ".yarn",
    "bower_components",
    "__pycache__",
];
const SKIPPED_PROBE_DEPTH: usize = 2;
const NO_HOOKS_PATH: &str = "/dev/null/molecule-archiver-no-hooks";
const MAX_METADATA: u64 = 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    InvalidWorkspace,
    InvalidRepository,
    UnsafeMetadata,
    Unavailable,
    TimedOut,
    MissingRefs,
    ExistingBundle,
    ExistingDestination,
    InvalidRestoreHead,
    InvalidBundle,
    EmptyMessage,
    BareRepository,
    OperationInProgress,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidWorkspace => "workspace is not a readable directory",
            Self::InvalidRepository => "invalid Git repository",
            Self::UnsafeMetadata => "Git repository metadata leaves the configured workspace",
            Self::Unavailable => "Git workspace operation failed",
            Self::TimedOut => "Git workspace operation timed out",
            Self::MissingRefs => "Git repository does not have commits to archive",
            Self::ExistingBundle => "a Git bundle already exists at the destination",
            Self::ExistingDestination => "restore destination is not an empty directory",
            Self::InvalidRestoreHead => "Git bundle does not contain the requested HEAD state",
            Self::InvalidBundle => "Git rejected the staged bundle",
            Self::EmptyMessage => "a non-empty checkpoint commit message is required",
            Self::BareRepository => "cannot checkpoint a bare Git repository",
            Self::OperationInProgress => {
                "cannot checkpoint a Git repository while an operation is in progress"
            }
        })
    }
}

impl std::error::Error for Error {}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unreadable {
    Symlink,
    Skipped,
    DepthLimit,
    Permission,
    Metadata,
}

impl Unreadable {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Symlink => "symlinked-directory",
            Self::Skipped => "skipped-directory",
            Self::DepthLimit => "depth-limit",
            Self::Permission => "unreadable-directory",
            Self::Metadata => "git-refused",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Repository {
    pub path: PathBuf,
    pub bare: bool,
    directory: PathBuf,
    git_directory: PathBuf,
}

#[derive(Default, Debug, Eq, PartialEq)]
pub struct Discovery {
    pub repositories: Vec<Repository>,
    pub unreadable: Vec<(PathBuf, Unreadable)>,
}

pub struct Options {
    pub skip_dirs: HashSet<String>,
    pub max_depth: usize,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            skip_dirs: DEFAULT_SKIP_DIRS
                .iter()
                .map(|name| (*name).to_owned())
                .collect(),
            max_depth: 6,
        }
    }
}

pub async fn discover(root: &Path, options: Options) -> Result<Discovery, Error> {
    let root = root.to_path_buf();
    tokio::task::spawn_blocking(move || discover_blocking(&root, options, false))
        .await
        .map_err(|_| Error::Unavailable)?
}

fn discover_blocking(
    root: &Path,
    options: Options,
    inspect_admin: bool,
) -> Result<Discovery, Error> {
    let canonical = fs::canonicalize(root).map_err(|_| Error::InvalidWorkspace)?;
    fs::read_dir(&canonical).map_err(|_| Error::InvalidWorkspace)?;
    let mut discovered = Discovery::default();
    let mut stack = vec![(canonical.clone(), 0)];
    while let Some((directory, depth)) = stack.pop() {
        let relative = relative_to(&canonical, &directory)?;
        let admin = inspect_admin && directory != canonical && directory.ends_with(".git");
        if !admin {
            match git_layout(&canonical, &directory) {
                Ok(Some((git_directory, bare))) => {
                    discovered.repositories.push(Repository {
                        path: relative.clone(),
                        bare,
                        directory: directory.clone(),
                        git_directory,
                    });
                    if bare && !inspect_admin {
                        continue;
                    }
                }
                Ok(None) => {}
                Err(_) => discovered
                    .unreadable
                    .push((relative.clone(), Unreadable::Metadata)),
            }
        }
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(_) => {
                discovered
                    .unreadable
                    .push((relative, Unreadable::Permission));
                continue;
            }
        };
        for entry in entries {
            let Ok(entry) = entry else {
                discovered
                    .unreadable
                    .push((relative.clone(), Unreadable::Permission));
                continue;
            };
            let child = entry.path();
            let kind = entry.file_type().map_err(|_| Error::Unavailable)?;
            let name = entry.file_name();
            if (!inspect_admin && name == ".git")
                || (admin && (name == "modules" || name == "worktrees"))
            {
                continue;
            }
            if kind.is_symlink() {
                if directory_link_unsearched(&canonical, &child) {
                    discovered
                        .unreadable
                        .push((relative_to(&canonical, &child)?, Unreadable::Symlink));
                }
                continue;
            }
            if !kind.is_dir() {
                continue;
            }
            if name
                .to_str()
                .is_some_and(|name| options.skip_dirs.contains(name))
            {
                probe_skipped_directory(&canonical, &child, &mut discovered.unreadable)?;
            } else if depth >= options.max_depth {
                discovered
                    .unreadable
                    .push((relative_to(&canonical, &child)?, Unreadable::DepthLimit));
            } else {
                stack.push((child, depth + 1));
            }
        }
    }
    discovered.repositories.sort_by(|a, b| a.path.cmp(&b.path));
    discovered.unreadable.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(discovered)
}

fn probe_skipped_directory(
    root: &Path,
    skipped: &Path,
    unreadable: &mut Vec<(PathBuf, Unreadable)>,
) -> Result<(), Error> {
    let mut queue = VecDeque::from([(skipped.to_path_buf(), 0usize)]);
    while let Some((dir, depth)) = queue.pop_front() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                continue;
            }
            Err(_) => {
                unreadable.push((relative_to(root, &dir)?, Unreadable::Permission));
                continue;
            }
        };
        if dir.join(".git").symlink_metadata().is_ok() || looks_like_bare(&dir) {
            unreadable.push((relative_to(root, &dir)?, Unreadable::Skipped));
            continue;
        }
        if depth >= SKIPPED_PROBE_DEPTH {
            continue;
        }
        for entry in entries {
            let Ok(entry) = entry else {
                continue;
            };
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() && entry.file_name() != ".git" {
                queue.push_back((entry.path(), depth + 1));
            }
        }
    }
    Ok(())
}

fn directory_link_unsearched(root: &Path, link: &Path) -> bool {
    match fs::metadata(link) {
        Ok(metadata) if metadata.is_dir() => {
            fs::canonicalize(link).map_or(true, |target| !target.starts_with(root))
        }
        Ok(_) => false,
        Err(error) => !matches!(
            error.kind(),
            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
        ),
    }
}

fn relative_to(root: &Path, path: &Path) -> Result<PathBuf, Error> {
    let relative = path.strip_prefix(root).map_err(|_| Error::UnsafeMetadata)?;
    Ok(if relative.as_os_str().is_empty() {
        ".".into()
    } else {
        relative.to_path_buf()
    })
}

// A packed mirror can lose its empty `refs` directory in a filesystem copy.
// Report the remaining repository data even when Git would refuse to open it.
fn looks_like_bare(path: &Path) -> bool {
    path.join("HEAD")
        .symlink_metadata()
        .is_ok_and(|meta| meta.is_file() || meta.is_symlink())
        && path
            .join("objects")
            .symlink_metadata()
            .is_ok_and(|meta| meta.is_dir() || meta.is_symlink())
}

fn bare_shaped(path: &Path) -> bool {
    path.join("HEAD")
        .symlink_metadata()
        .is_ok_and(|meta| meta.is_file())
        && path
            .join("objects")
            .symlink_metadata()
            .is_ok_and(|meta| meta.is_dir())
        && path
            .join("refs")
            .symlink_metadata()
            .is_ok_and(|meta| meta.is_dir())
}

fn git_layout(root: &Path, directory: &Path) -> Result<Option<(PathBuf, bool)>, Error> {
    let git = directory.join(".git");
    let metadata = match git.symlink_metadata() {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return if bare_shaped(directory) {
                Ok(Some((directory.to_path_buf(), true)))
            } else if looks_like_bare(directory) {
                Err(Error::InvalidRepository)
            } else {
                Ok(None)
            };
        }
        Err(_) => return Err(Error::InvalidRepository),
    };
    if metadata.is_dir() {
        return Ok(Some((git, false)));
    }
    if !metadata.is_file() {
        return Err(Error::UnsafeMetadata);
    }
    let mut pointer = String::new();
    File::open(&git)
        .map_err(|_| Error::InvalidRepository)?
        .take(MAX_METADATA + 1)
        .read_to_string(&mut pointer)
        .map_err(|_| Error::InvalidRepository)?;
    if pointer.len() as u64 > MAX_METADATA {
        return Err(Error::InvalidRepository);
    }
    let value = pointer
        .strip_prefix("gitdir: ")
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.contains(['\n', '\r', '\0']))
        .ok_or(Error::InvalidRepository)?;
    let git = fs::canonicalize(directory.join(value)).map_err(|_| Error::InvalidRepository)?;
    if !git.starts_with(root) || !git.is_dir() {
        return Err(Error::UnsafeMetadata);
    }
    Ok(Some((git, false)))
}

/// Parse NUL-delimited porcelain status, including the two records of a rename or copy.
pub fn parse_porcelain_z(output: &str) -> Vec<String> {
    let mut records = output.split_terminator('\0');
    let mut parsed = Vec::new();
    while let Some(record) = records.next() {
        if record.is_empty() {
            continue;
        }
        if let Some(origin) = record
            .starts_with(['R', 'C'])
            .then(|| records.next())
            .flatten()
        {
            parsed.push(format!("{record} <- {origin}"));
        } else {
            parsed.push(record.to_owned());
        }
    }
    parsed
}

pub struct Git {
    executable: PathBuf,
    deadline: Duration,
}

impl Git {
    pub fn new(executable: PathBuf, deadline: Duration) -> Result<Self, Error> {
        if !executable.is_absolute() || deadline.is_zero() {
            return Err(Error::Unavailable);
        }
        Ok(Self {
            executable,
            deadline,
        })
    }

    /// Create a standalone bundle of every reachable ref and verify its pack before publication.
    pub async fn bundle_repo(
        &self,
        repository: &Repository,
        destination: &Path,
    ) -> Result<(), Error> {
        if !destination.is_absolute() {
            return Err(Error::UnsafeMetadata);
        }
        if destination.symlink_metadata().is_ok() {
            return Err(Error::ExistingBundle);
        }
        validate_bundle_source(repository)?;
        let parent = destination.parent().ok_or(Error::UnsafeMetadata)?;
        let staging = tempfile::Builder::new()
            .prefix("rust-git-bundle-")
            .tempdir_in(parent)
            .map_err(|_| Error::Unavailable)?;
        let staged = staging.path().join("checkpoint.bundle");
        let head = self
            .run(repository, &["rev-parse", "--verify", "HEAD"], None)
            .await?;
        if !head.success {
            let refs = self
                .run(
                    repository,
                    &["for-each-ref", "--count=1", "--format=%(refname)", "refs/"],
                    None,
                )
                .await?;
            if !refs.success {
                return Err(Error::InvalidRepository);
            }
            if refs.output.is_empty() {
                return Err(Error::MissingRefs);
            }
        }
        let output = self
            .run(
                repository,
                &["bundle", "create", "--"],
                Some((&staged, "--all")),
            )
            .await?;
        if !output.success || !staged.is_file() {
            return Err(Error::Unavailable);
        }
        self.verify_bundle_restorable(&staged).await?;
        fs::hard_link(&staged, destination).map_err(|error| {
            if error.kind() == io::ErrorKind::AlreadyExists {
                Error::ExistingBundle
            } else {
                Error::Unavailable
            }
        })?;
        Ok(())
    }

    async fn run(
        &self,
        repo: &Repository,
        args: &[&str],
        trailing: Option<(&Path, &str)>,
    ) -> Result<ProcessOutput, Error> {
        let mut command = self.command(&repo.directory);
        command.arg("--git-dir").arg(&repo.git_directory);
        if !repo.bare {
            command
                .args(["-c", "core.bare=false"])
                .arg("--work-tree")
                .arg(&repo.directory);
        }
        command.args(args);
        if let Some((path, flag)) = trailing {
            command.arg(path);
            if !flag.is_empty() {
                command.arg(flag);
            }
        }
        self.run_command(command).await
    }

    fn command(&self, directory: &Path) -> Command {
        let mut command = Command::new(&self.executable);
        command
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .current_dir(directory)
            .args([
                "-c",
                "status.showUntrackedFiles=all",
                "-c",
                "core.excludesFile=/dev/null",
                "-c",
                "core.attributesFile=/dev/null",
                "-c",
                "core.fsmonitor=false",
                "-c",
                &format!("core.hooksPath={NO_HOOKS_PATH}"),
                "-c",
                "core.quotePath=false",
                "-c",
                "core.precomposeUnicode=false",
                "-c",
                "core.ignorecase=false",
                "-c",
                "diff.noprefix=false",
                "-c",
                "diff.ignoreSubmodules=none",
                "-c",
                "gc.auto=0",
            ]);
        command
    }

    async fn run_command(&self, mut command: Command) -> Result<ProcessOutput, Error> {
        command
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        timeout(self.deadline, async {
            let mut child = command.spawn().map_err(|_| Error::Unavailable)?;
            let mut output = Vec::new();
            child
                .stdout
                .take()
                .ok_or(Error::Unavailable)?
                .take(MAX_METADATA + 1)
                .read_to_end(&mut output)
                .await
                .map_err(|_| Error::Unavailable)?;
            if output.len() as u64 > MAX_METADATA {
                return Err(Error::Unavailable);
            }
            let status = child.wait().await.map_err(|_| Error::Unavailable)?;
            Ok(ProcessOutput {
                success: status.success(),
                exit_code: status.code(),
                output,
            })
        })
        .await
        .map_err(|_| Error::TimedOut)?
    }
}

struct ProcessOutput {
    success: bool,
    exit_code: Option<i32>,
    output: Vec<u8>,
}

fn validate_bundle_source(repo: &Repository) -> Result<(), Error> {
    let state = &repo.git_directory;
    if !bare_shaped(state)
        || state
            .join("objects/info/alternates")
            .symlink_metadata()
            .is_ok()
        || state.join("commondir").symlink_metadata().is_ok()
    {
        return Err(Error::UnsafeMetadata);
    }
    let path = state.join("config");
    if !path
        .symlink_metadata()
        .is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_METADATA)
    {
        return Err(Error::UnsafeMetadata);
    }
    let config = fs::read_to_string(path).map_err(|_| Error::InvalidRepository)?;
    if config.lines().any(|line| {
        line.trim_start()
            .to_ascii_lowercase()
            .starts_with("[include")
    }) {
        return Err(Error::UnsafeMetadata);
    }
    Ok(())
}
