//! Capture explicitly declared DuckDB database files and their WALs.

use std::{
    collections::HashSet,
    fs::{self, File, Metadata as FileMetadata, OpenOptions},
    io::{self, Read},
    num::NonZeroUsize,
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use async_trait::async_trait;
use molecule_api::project_archive::{
    CaptureInput, Error, ExternalCapture, ExternalRecord, ExternalRestore, ExternalStateProvider,
    Metadata, Part,
};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};

pub const KIND: &str = "duckdb";
pub const PART_PREFIX: &str = "database/duckdb/";
pub const WAL_SUFFIX: &str = ".wal";
const ENCODE: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

#[async_trait]
pub trait DatabasePaths: Send + Sync {
    async fn paths(&self, project_id: &str) -> Result<Vec<PathBuf>, Error>;
}

/// Takes byte copies of databases and WALs. Quiesce writers before capturing.
pub struct DuckdbState {
    paths: Arc<dyn DatabasePaths>,
    max_bytes: NonZeroUsize,
}

impl DuckdbState {
    pub fn new(paths: Arc<dyn DatabasePaths>, max_bytes: NonZeroUsize) -> Self {
        Self { paths, max_bytes }
    }

    async fn declared(&self, project_id: &str) -> Result<Vec<(PathBuf, PathBuf)>, Error> {
        let paths = self.paths.paths(project_id).await?;
        let mut seen = HashSet::new();
        let mut databases = Vec::new();
        for path in paths {
            validate_path(&path)?;
            let mut sibling = path.as_os_str().to_owned();
            sibling.push(".wal");
            let wal = PathBuf::from(sibling);
            if !seen.insert(path.clone()) || !seen.insert(wal.clone()) {
                return Err(Error::DuplicatePath);
            }
            databases.push((path, wal));
        }
        Ok(databases)
    }
}

#[async_trait]
impl ExternalStateProvider for DuckdbState {
    fn kind(&self) -> &str {
        KIND
    }

    async fn capture(&self, input: CaptureInput<'_>) -> Result<ExternalCapture, Error> {
        let declared = self.declared(input.project_id).await?;
        let limit = self.max_bytes.get();
        tokio::task::spawn_blocking(move || capture(declared, limit))
            .await
            .map_err(|_| Error::Unavailable)?
    }

    async fn restore(&self, input: ExternalRestore<'_>) -> Result<(), Error> {
        let allowed: HashSet<_> = self
            .declared(input.project_id)
            .await?
            .into_iter()
            .flat_map(|(main, wal)| [main, wal])
            .collect();
        let mut seen = HashSet::new();
        let mut files = Vec::new();
        for record in input.records {
            let target = PathBuf::from(&record.id);
            if record.kind != KIND || !allowed.contains(&target) {
                return Err(Error::InvalidInput);
            }
            if !seen.insert(target.clone()) {
                return Err(Error::DuplicatePath);
            }
            let part = record.part.as_deref().ok_or(Error::MissingPart)?;
            if part != part_name(&record.id) {
                return Err(Error::InvalidArtifact);
            }
            let source = (input.part_path)(part)?;
            validate_path(&source)?;
            files.push((source, target));
        }
        let limit = self.max_bytes.get();
        tokio::task::spawn_blocking(move || restore(files, limit))
            .await
            .map_err(|_| Error::Unavailable)?
    }
}

fn validate_path(path: &Path) -> Result<(), Error> {
    if !path.is_absolute()
        || path.file_name().is_none()
        || path.to_str().is_none()
        || path.components().any(|part| part == Component::ParentDir)
    {
        return Err(Error::UnsafePath);
    }
    Ok(())
}

fn metadata(path: &Path, optional: bool) -> Result<Option<FileMetadata>, Error> {
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => Ok(Some(meta)),
        Ok(_) => Err(Error::UnsafePath),
        Err(error) if optional && error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(Error::Unavailable),
    }
}

fn open_part(path: &Path) -> Result<File, Error> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|error| {
        #[cfg(unix)]
        if error.raw_os_error() == Some(libc::ELOOP) {
            return Error::UnsafePath;
        }
        #[cfg(not(unix))]
        let _ = error;
        Error::Unavailable
    })?;
    if !file.metadata().map_err(|_| Error::Unavailable)?.is_file() {
        return Err(Error::UnsafePath);
    }
    Ok(file)
}

fn capture(
    databases: Vec<(PathBuf, PathBuf)>,
    mut remaining: usize,
) -> Result<ExternalCapture, Error> {
    let mut files = Vec::new();
    for (main, wal) in databases {
        for (path, optional) in [(main, false), (wal, true)] {
            if let Some(meta) = metadata(&path, optional)? {
                remaining = subtract_size(remaining, meta.len())?;
                files.push((path, meta));
            }
        }
    }
    let mut capture = ExternalCapture::default();
    for (path, original) in files {
        let source = path.to_str().ok_or(Error::UnsafePath)?;
        let part = part_name(source);
        let mut content = Vec::new();
        let file = open_part(&path)?;
        file.take(original.len().saturating_add(1))
            .read_to_end(&mut content)
            .map_err(|_| Error::Unavailable)?;
        let current = metadata(&path, false)?.ok_or(Error::Unavailable)?;
        if u64::try_from(content.len()).ok() != Some(original.len())
            || current.len() != original.len()
            || current.modified().map_err(|_| Error::Unavailable)?
                != original.modified().map_err(|_| Error::Unavailable)?
        {
            return Err(Error::Unavailable);
        }
        capture.parts.push(Part {
            path: part.clone(),
            content,
            mode: Some(0o600),
            kind: Some("database".into()),
            meta: Some(Metadata::from([
                ("engine".into(), KIND.into()),
                ("source".into(), source.into()),
            ])),
        });
        capture.records.push(ExternalRecord {
            kind: KIND.into(),
            id: source.into(),
            part: Some(part),
            detail: None,
        });
    }
    Ok(capture)
}

fn restore(files: Vec<(PathBuf, PathBuf)>, mut remaining: usize) -> Result<(), Error> {
    let mut staged = Vec::new();
    for (source, target) in files {
        let expected = metadata(&source, false)?.ok_or(Error::Unavailable)?.len();
        remaining = subtract_size(remaining, expected)?;
        match target.symlink_metadata() {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Ok(_) => return Err(Error::InvalidInput),
            Err(_) => return Err(Error::Unavailable),
        }
        let parent = target.parent().ok_or(Error::UnsafePath)?;
        fs::create_dir_all(parent).map_err(|_| Error::Unavailable)?;
        let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|_| Error::Unavailable)?;
        let mut input = open_part(&source)?;
        let copied = io::copy(
            &mut (&mut input).take(expected.saturating_add(1)),
            file.as_file_mut(),
        )
        .map_err(|_| Error::Unavailable)?;
        if copied != expected {
            return Err(Error::InvalidArtifact);
        }
        file.as_file().sync_all().map_err(|_| Error::Unavailable)?;
        staged.push((file, target));
    }
    for (file, target) in staged {
        file.persist_noclobber(target)
            .map_err(|_| Error::Unavailable)?;
    }
    Ok(())
}

fn subtract_size(remaining: usize, size: u64) -> Result<usize, Error> {
    remaining
        .checked_sub(usize::try_from(size).map_err(|_| Error::SizeLimit)?)
        .ok_or(Error::SizeLimit)
}

/// Compute the archive part path for a DuckDB database or WAL file path.
pub fn part_name(id: &str) -> String {
    format!("{PART_PREFIX}{}", utf8_percent_encode(id, ENCODE))
}
