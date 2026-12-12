use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
};

use crate::{Error, Git, Repository};

/// Reproduce the source HEAD when its state is known, or select a matching branch.
#[derive(Debug, Default)]
pub enum RestoreHead {
    #[default]
    Automatic,
    Branch(String),
    Detached,
}

struct BundleRefs {
    references: BTreeMap<String, String>,
    head: Option<String>,
    object_format: &'static str,
}

impl Git {
    /// Check the bundle header and its prerequisites against an empty repository.
    pub async fn verify_bundle(&self, bundle: &Path) -> Result<(), Error> {
        let scratch = tempfile::Builder::new()
            .prefix("rust-git-header-")
            .tempdir()
            .map_err(|_| Error::Unavailable)?;
        let refs = self.bundle_refs(bundle, scratch.path()).await?;
        let mut init = self.command(scratch.path());
        init.args(["init", "--bare", "--quiet"])
            .arg(format!("--object-format={}", refs.object_format));
        if !self.run_command(init).await?.success {
            return Err(Error::Unavailable);
        }
        let mut verify = self.command(scratch.path());
        verify.args(["bundle", "verify", "--"]).arg(bundle);
        self.run_command(verify)
            .await?
            .success
            .then_some(())
            .ok_or(Error::InvalidBundle)
    }

    /// Verify a standalone bundle by restoring its objects and every advertised ref.
    pub async fn verify_bundle_restorable(&self, bundle: &Path) -> Result<(), Error> {
        let scratch = tempfile::Builder::new()
            .prefix("rust-git-verify-")
            .tempdir()
            .map_err(|_| Error::Unavailable)?;
        let refs = self.bundle_refs(bundle, scratch.path()).await?;
        let git_directory = scratch.path().join("restored.git");
        self.restore_mirror(bundle, &git_directory, &refs).await
    }

    /// Restore a standalone bundle and its refs into a new or empty working directory.
    pub async fn restore_repo(
        &self,
        bundle: &Path,
        destination: &Path,
        head: RestoreHead,
    ) -> Result<(), Error> {
        if !destination.is_absolute() {
            return Err(Error::UnsafeMetadata);
        }
        check_destination(destination)?;
        let parent = destination.parent().ok_or(Error::UnsafeMetadata)?;
        let refs = self
            .bundle_refs(bundle, std::env::temp_dir().as_path())
            .await?;
        fs::create_dir_all(parent).map_err(|_| Error::Unavailable)?;
        let scratch = tempfile::Builder::new()
            .prefix("rust-git-restore-")
            .tempdir_in(parent)
            .map_err(|_| Error::Unavailable)?;
        let repo = Repository {
            path: PathBuf::from("."),
            directory: scratch.path().to_path_buf(),
            git_directory: scratch.path().join(".git"),
            bare: false,
        };
        self.restore_mirror(bundle, &repo.git_directory, &refs)
            .await?;
        self.configure_work_tree(&repo, &refs, head).await?;
        check_destination(destination)?;
        fs::rename(scratch.path(), destination).map_err(|error| {
            if matches!(
                error.kind(),
                io::ErrorKind::AlreadyExists | io::ErrorKind::DirectoryNotEmpty
            ) {
                Error::ExistingDestination
            } else {
                Error::Unavailable
            }
        })
    }

    async fn bundle_refs(&self, bundle: &Path, directory: &Path) -> Result<BundleRefs, Error> {
        if !bundle.is_absolute() {
            return Err(Error::UnsafeMetadata);
        }
        if !bundle
            .symlink_metadata()
            .is_ok_and(|metadata| metadata.is_file())
        {
            return Err(Error::InvalidBundle);
        }
        let mut command = self.command(directory);
        command.args(["bundle", "list-heads", "--"]).arg(bundle);
        let output = self.run_command(command).await?;
        if !output.success {
            return Err(Error::InvalidBundle);
        }
        let output = String::from_utf8(output.output).map_err(|_| Error::InvalidBundle)?;
        let mut refs = parse_refs(&output)?;
        let object_format = match refs.values().next().map(String::len) {
            Some(40) => "sha1",
            Some(64) => "sha256",
            _ => return Err(Error::InvalidBundle),
        };
        let head = refs.remove("HEAD");
        Ok(BundleRefs {
            references: refs,
            head,
            object_format,
        })
    }

    async fn restore_mirror(
        &self,
        bundle: &Path,
        directory: &Path,
        refs: &BundleRefs,
    ) -> Result<(), Error> {
        let parent = directory.parent().ok_or(Error::UnsafeMetadata)?;
        let mut clone = self.command(parent);
        clone
            .env("GIT_ALLOW_PROTOCOL", "file")
            .args(["clone", "--mirror", "--no-local", "--quiet", "--"])
            .arg(bundle)
            .arg(directory);
        if !self.run_command(clone).await?.success {
            return Err(Error::InvalidBundle);
        }
        let mut show = self.command(directory);
        show.args(["for-each-ref", "--format=%(objectname) %(refname)", "refs/"]);
        let output = self.run_command(show).await?;
        if !output.success {
            return Err(Error::InvalidBundle);
        }
        let output = String::from_utf8(output.output).map_err(|_| Error::InvalidBundle)?;
        if parse_refs(&output)? != refs.references {
            return Err(Error::InvalidBundle);
        }
        if let Some(head) = &refs.head {
            let mut object = self.command(directory);
            object.args(["cat-file", "-e", &format!("{head}^{{commit}}")]);
            if !self.run_command(object).await?.success {
                return Err(Error::InvalidBundle);
            }
        }
        Ok(())
    }

    async fn configure_work_tree(
        &self,
        repo: &Repository,
        refs: &BundleRefs,
        choice: RestoreHead,
    ) -> Result<(), Error> {
        self.restore_command(
            repo,
            &["config", "--local", "--remove-section", "remote.origin"],
        )
        .await?;
        self.restore_command(repo, &["config", "--local", "core.bare", "false"])
            .await?;
        let branch = match choice {
            RestoreHead::Branch(branch) => {
                if branch.trim().is_empty() {
                    return Err(Error::InvalidRestoreHead);
                }
                let branch = if branch.starts_with("refs/") {
                    branch
                } else {
                    format!("refs/heads/{branch}")
                };
                if !self
                    .run(repo, &["check-ref-format", &branch], None)
                    .await?
                    .success
                    || (refs.head.is_some() && !refs.references.contains_key(&branch))
                {
                    return Err(Error::InvalidRestoreHead);
                }
                Some(branch)
            }
            RestoreHead::Detached => {
                if refs.head.is_none() {
                    return Err(Error::InvalidRestoreHead);
                }
                None
            }
            RestoreHead::Automatic => match &refs.head {
                Some(head) => refs
                    .references
                    .iter()
                    .find(|(name, object)| name.starts_with("refs/heads/") && *object == head)
                    .map(|(branch, _)| branch.clone()),
                None => {
                    let unborn = "refs/heads/molecule-restore-unborn".to_owned();
                    let branch = std::iter::once(unborn.clone())
                        .chain((1..).map(|number| format!("{unborn}-{number}")))
                        .find(|branch| !refs.references.contains_key(branch))
                        .expect("a finite set of refs cannot contain every unborn name");
                    Some(branch)
                }
            },
        };
        let checkout = if let Some(branch) = branch {
            self.restore_command(repo, &["symbolic-ref", "HEAD", &branch])
                .await?;
            refs.references.contains_key(&branch)
        } else {
            let head = refs.head.as_deref().ok_or(Error::InvalidRestoreHead)?;
            self.restore_command(repo, &["update-ref", "--no-deref", "HEAD", head])
                .await?;
            true
        };
        if checkout {
            let overrides = self.filter_overrides_for(repo).await?;
            let mut reset_args: Vec<&str> = overrides.iter().map(String::as_str).collect();
            reset_args.extend(["reset", "--hard", "--quiet", "--no-recurse-submodules"]);
            self.restore_command(repo, &reset_args).await?;
        }
        Ok(())
    }

    async fn restore_command(&self, repo: &Repository, args: &[&str]) -> Result<(), Error> {
        self.run(repo, args, None)
            .await?
            .success
            .then_some(())
            .ok_or(Error::InvalidBundle)
    }
}

fn parse_refs(output: &str) -> Result<BTreeMap<String, String>, Error> {
    let mut refs = BTreeMap::new();
    for line in output.lines() {
        let (object, name) = line.split_once(' ').ok_or(Error::InvalidBundle)?;
        if !matches!(object.len(), 40 | 64)
            || !object.bytes().all(|byte| byte.is_ascii_hexdigit())
            || (name != "HEAD" && !name.starts_with("refs/"))
            || refs.insert(name.to_owned(), object.to_owned()).is_some()
        {
            return Err(Error::InvalidBundle);
        }
    }
    Ok(refs)
}

fn check_destination(path: &Path) -> Result<(), Error> {
    match path.symlink_metadata() {
        Ok(metadata) if metadata.is_dir() => {
            let mut entries = fs::read_dir(path).map_err(|_| Error::ExistingDestination)?;
            entries
                .next()
                .is_none()
                .then_some(())
                .ok_or(Error::ExistingDestination)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        _ => Err(Error::ExistingDestination),
    }
}
