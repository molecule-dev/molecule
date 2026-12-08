//! Consistent, bounded SQL exports of explicitly declared SQLite databases.

mod dump;

use std::{
    collections::HashSet,
    fs,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::Arc,
};

use async_trait::async_trait;
use molecule_api::project_archive::{
    CaptureInput, Error, ExternalCapture, ExternalRecord, ExternalRestore, ExternalStateProvider,
    Metadata, Part,
};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};

pub const KIND: &str = "sqlite";
const PERCENT_ENCODE: &AsciiSet = &NON_ALPHANUMERIC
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

pub struct SqliteState {
    paths: Arc<dyn DatabasePaths>,
    max_dump_bytes: NonZeroUsize,
}

impl SqliteState {
    pub fn new(paths: Arc<dyn DatabasePaths>, max_dump_bytes: NonZeroUsize) -> Self {
        Self {
            paths,
            max_dump_bytes,
        }
    }

    async fn declared(&self, project_id: &str) -> Result<Vec<PathBuf>, Error> {
        let paths = self.paths.paths(project_id).await?;
        let mut seen = HashSet::new();
        for path in &paths {
            if !path.is_absolute() || path.to_str().is_none() {
                return Err(Error::UnsafePath);
            }
            if !seen.insert(path.as_path()) {
                return Err(Error::DuplicatePath);
            }
        }
        Ok(paths)
    }
}

#[async_trait]
impl ExternalStateProvider for SqliteState {
    fn kind(&self) -> &str {
        KIND
    }

    async fn capture(&self, input: CaptureInput<'_>) -> Result<ExternalCapture, Error> {
        let paths = self.declared(input.project_id).await?;
        let limit = self.max_dump_bytes.get();
        tokio::task::spawn_blocking(move || {
            for path in &paths {
                require_file(path)?;
            }
            let mut capture = ExternalCapture::default();
            for path in paths {
                let source = path.to_str().ok_or(Error::UnsafePath)?;
                let name = part_path(source);
                let content = dump::export(&path, limit)?;
                capture.parts.push(Part {
                    path: name.clone(),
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
                    part: Some(name),
                    detail: None,
                });
            }
            Ok(capture)
        })
        .await
        .map_err(|_| Error::Unavailable)?
    }

    async fn restore(&self, input: ExternalRestore<'_>) -> Result<(), Error> {
        let allowed: HashSet<_> = self.declared(input.project_id).await?.into_iter().collect();
        let mut seen = HashSet::new();
        let mut files = Vec::new();
        for record in input.records {
            let target = PathBuf::from(&record.id);
            if record.kind != KIND || !allowed.contains(&target) || !seen.insert(target.clone()) {
                return Err(Error::InvalidInput);
            }
            let part = record.part.as_deref().ok_or(Error::MissingPart)?;
            if part != part_path(&record.id) {
                return Err(Error::InvalidArtifact);
            }
            let source = (input.part_path)(part)?;
            if !source.is_absolute() {
                return Err(Error::UnsafePath);
            }
            files.push((source, target));
        }
        let limit = self.max_dump_bytes.get();
        tokio::task::spawn_blocking(move || restore_files(files, limit))
            .await
            .map_err(|_| Error::Unavailable)?
    }
}

fn restore_files(files: Vec<(PathBuf, PathBuf)>, limit: usize) -> Result<(), Error> {
    for (source, target) in &files {
        require_file(source)?;
        match target.symlink_metadata() {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Ok(_) => return Err(Error::InvalidInput),
            Err(_) => return Err(Error::Unavailable),
        }
    }
    let mut ready = Vec::new();
    for (source, target) in files {
        let parent = target.parent().ok_or(Error::UnsafePath)?;
        let staged = dump::import(&source, parent, limit)?;
        ready.push((staged, target));
    }
    for (file, target) in ready {
        file.persist_noclobber(target)
            .map_err(|_| Error::Unavailable)?;
    }
    Ok(())
}

fn require_file(path: &Path) -> Result<(), Error> {
    if fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file()) {
        return Ok(());
    }
    Err(Error::Unavailable)
}

fn part_path(id: &str) -> String {
    format!(
        "database/sqlite/{}.sql",
        utf8_percent_encode(id, PERCENT_ENCODE)
    )
}
