use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

use molecule_api::project_archive::Error;
use tempfile::{Builder, TempDir};

type FileContents = BTreeMap<String, Vec<u8>>;

pub(super) async fn scratch(base: Option<&Path>) -> Result<TempDir, Error> {
    let base = base.map(Path::to_owned);
    blocking(move || make_scratch(base.as_deref())).await
}

fn make_scratch(base: Option<&Path>) -> Result<TempDir, Error> {
    let mut builder = Builder::new();
    builder.prefix("rust-motherduck-");
    match base {
        Some(base) if base.is_absolute() => builder.tempdir_in(base),
        Some(_) => return Err(Error::UnsafePath),
        None => builder.tempdir(),
    }
    .map_err(|_| Error::Unavailable)
}

pub(super) fn literal(path: &Path) -> Result<String, Error> {
    let path = path
        .to_str()
        .filter(|value| !value.contains('\0'))
        .ok_or(Error::UnsafePath)?;
    Ok(format!("'{}'", path.replace('\'', "''")))
}

pub(super) fn validate(name: &str) -> Result<(), Error> {
    if name.len() > 1024
        || name.split('/').any(|component| {
            component.is_empty()
                || component == "."
                || component == ".."
                || !component
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        })
        || !(matches!(name, "schema.sql" | "load.sql") || name.ends_with(".parquet"))
    {
        return Err(Error::UnsafePath);
    }
    Ok(())
}

pub(super) async fn capture(root: PathBuf, limit: usize) -> Result<(FileContents, usize), Error> {
    blocking(move || {
        let mut remaining = limit;
        let mut found = BTreeMap::new();
        walk(&root, Path::new(""), &mut found, &mut remaining)?;
        required(&found)?;
        Ok((found, limit - remaining))
    })
    .await
}

fn walk(
    root: &Path,
    subdirectory: &Path,
    found: &mut FileContents,
    remaining: &mut usize,
) -> Result<(), Error> {
    if subdirectory.components().count() > 16 {
        return Err(Error::UnsafePath);
    }
    for entry in fs::read_dir(root.join(subdirectory)).map_err(|_| Error::Unavailable)? {
        let entry = entry.map_err(|_| Error::Unavailable)?;
        let relative = subdirectory.join(entry.file_name());
        let kind = entry.file_type().map_err(|_| Error::Unavailable)?;
        if kind.is_dir() {
            walk(root, &relative, found, remaining)?;
        } else if kind.is_file() {
            let name = relative.to_str().ok_or(Error::UnsafePath)?;
            validate(name)?;
            if found.len() >= 10_000 {
                return Err(Error::SizeLimit);
            }
            found.insert(name.into(), read(&entry.path(), remaining)?);
        } else {
            return Err(Error::UnsafePath);
        }
    }
    Ok(())
}

fn required<T>(parts: &BTreeMap<String, T>) -> Result<(), Error> {
    if parts.contains_key("schema.sql") && parts.contains_key("load.sql") {
        Ok(())
    } else {
        Err(Error::MissingPart)
    }
}

pub(super) async fn stage(
    files: BTreeMap<String, PathBuf>,
    limit: usize,
) -> Result<(TempDir, usize, Vec<String>), Error> {
    blocking(move || {
        required(&files)?;
        if files.len() > 10_000 {
            return Err(Error::SizeLimit);
        }
        let workspace = make_scratch(None)?;
        let mut scripts = BTreeMap::new();
        let mut remaining = limit;
        for (name, source) in &files {
            if !source.is_absolute() {
                return Err(Error::UnsafePath);
            }
            let content = read(source, &mut remaining)?;
            if matches!(name.as_str(), "schema.sql" | "load.sql") {
                let text = String::from_utf8(content).map_err(|_| Error::InvalidArtifact)?;
                scripts.insert(name.as_str(), text);
            } else {
                let target = workspace.path().join(name);
                let parent = target.parent().ok_or(Error::UnsafePath)?;
                fs::create_dir_all(parent).map_err(|_| Error::Unavailable)?;
                fs::write(target, content).map_err(|_| Error::Unavailable)?;
            }
        }
        let statements = super::restore::plan(
            &scripts["schema.sql"],
            &scripts["load.sql"],
            &files,
            workspace.path(),
        )?;
        Ok((workspace, limit - remaining, statements))
    })
    .await
}

fn read(path: &Path, remaining: &mut usize) -> Result<Vec<u8>, Error> {
    let metadata = path.symlink_metadata().map_err(|_| Error::Unavailable)?;
    if !metadata.is_file() {
        return Err(Error::UnsafePath);
    }
    let size = usize::try_from(metadata.len()).map_err(|_| Error::SizeLimit)?;
    *remaining = remaining.checked_sub(size).ok_or(Error::SizeLimit)?;
    let mut content = Vec::new();
    fs::File::open(path)
        .and_then(|file| {
            file.take(metadata.len().saturating_add(1))
                .read_to_end(&mut content)
        })
        .map_err(|_| Error::Unavailable)?;
    if content.len() != size {
        return Err(Error::InvalidArtifact);
    }
    Ok(content)
}

async fn blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, Error> + Send + 'static,
) -> Result<T, Error> {
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|_| Error::Unavailable)?
}
