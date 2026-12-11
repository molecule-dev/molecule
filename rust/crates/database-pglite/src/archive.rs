//! Capture and re-open checkpointed PGlite data directories.

use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Read},
    num::NonZeroUsize,
    path::{Component, Path, PathBuf},
    rc::Rc,
    sync::Arc,
};

use async_trait::async_trait;
use flate2::{Compression, read::MultiGzDecoder, write::GzEncoder};
use molecule_api::{
    database::{Cell, Database},
    project_archive::{
        CaptureInput, Detail, Error, ExternalCapture, ExternalRecord, ExternalRestore,
        ExternalStateProvider, Metadata, Part,
    },
};
use molecule_api_sqlx::FailureReporter;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use sha2::{Digest, Sha256};

use crate::{Config, Pglite, persistent_directory};

pub const KIND: &str = "pglite";
pub const DUMP_FORMAT: &str = "pglite-datadir-tar-gzip";
pub const MEMORY_DATA_DIR: &str = "memory://";
pub const DEFAULT_MAX_DATA_DIR_BYTES: usize = 2 * 1024 * 1024 * 1024;
const PATH_ENCODE: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');
type Counts = BTreeMap<String, String>;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub enum DataDir {
    Memory,
    Folder(PathBuf),
}

/// Parse a declared PGlite data directory string (`"memory://"` or an absolute path).
pub fn parse_data_dir(raw: &str) -> Result<DataDir, Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(Error::InvalidInput);
    }
    if trimmed == MEMORY_DATA_DIR {
        return Ok(DataDir::Memory);
    }
    if trimmed.contains("://") {
        return Err(Error::UnsafePath);
    }
    let path = normalize_folder_path(Path::new(trimmed))?;
    Ok(DataDir::Folder(path))
}

fn normalize_folder_path(path: &Path) -> Result<PathBuf, Error> {
    if !path.is_absolute() || path.to_str().is_none() {
        return Err(Error::UnsafePath);
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::Normal(part) => normalized.push(part),
            Component::ParentDir | Component::Prefix(_) => return Err(Error::UnsafePath),
        }
    }
    if normalized.file_name().is_none() {
        return Err(Error::UnsafePath);
    }
    Ok(normalized)
}

#[async_trait]
pub trait DataDirectories: Send + Sync {
    async fn directories(&self, project: &str) -> Result<Vec<DataDir>, Error>;
}

/// Archives offline persistent folders and records volatile declarations explicitly.
pub struct PgliteArchive {
    directories: Arc<dyn DataDirectories>,
    engine: Config,
    max_bytes: NonZeroUsize,
}

impl PgliteArchive {
    pub fn new(
        directories: Arc<dyn DataDirectories>,
        engine: Config,
        max_bytes: NonZeroUsize,
    ) -> Self {
        Self {
            directories,
            engine,
            max_bytes,
        }
    }

    async fn declared(&self, project: &str) -> Result<Vec<DataDir>, Error> {
        let raw = self.directories.directories(project).await?;
        let mut directories = Vec::with_capacity(raw.len());
        let mut seen = HashSet::new();
        for directory in raw {
            let normalized = match directory {
                DataDir::Memory => DataDir::Memory,
                DataDir::Folder(path) => DataDir::Folder(normalize_folder_path(&path)?),
            };
            if !seen.insert(normalized.clone()) {
                return Err(Error::DuplicatePath);
            }
            directories.push(normalized);
        }
        Ok(directories)
    }

    async fn open(&self, directory: PathBuf) -> Result<Pglite, Error> {
        Pglite::open(
            Config {
                data_directory: Some(directory),
                ..self.engine.clone()
            },
            FailureReporter::default(),
        )
        .await
        .map_err(|_| Error::Unavailable)
    }

    async fn verify(&self, directory: PathBuf, counts: &Counts) -> Result<(), Error> {
        let pool = self.open(directory).await?;
        let observed = describe(&pool).await?.1;
        pool.stop_retaining_lease()
            .await
            .map_err(|_| Error::Unavailable)?;
        if &observed != counts {
            return Err(Error::InvalidArtifact);
        }
        Ok(())
    }
}

#[async_trait]
impl ExternalStateProvider for PgliteArchive {
    fn kind(&self) -> &str {
        KIND
    }

    async fn capture(&self, input: CaptureInput<'_>) -> Result<ExternalCapture, Error> {
        let directories = self.declared(input.project_id).await?;
        for directory in &directories {
            if let DataDir::Folder(path) = directory {
                marker(path)?;
            }
        }
        let mut capture = ExternalCapture::default();
        let mut remaining = self.max_bytes.get();
        for directory in directories {
            let DataDir::Folder(path) = directory else {
                capture.records.push(ExternalRecord {
                    kind: KIND.into(),
                    id: MEMORY_DATA_DIR.into(),
                    part: None,
                    detail: Some(BTreeMap::from([("durable".into(), Detail::Boolean(false))])),
                });
                continue;
            };
            let id = path.to_str().ok_or(Error::UnsafePath)?.to_owned();
            let database = self.open(path.clone()).await?;
            let (version, counts) = describe(&database).await?;
            database
                .query("CHECKPOINT", &[])
                .await
                .map_err(|_| Error::Unavailable)?;
            let lease = database
                .stop_retaining_lease()
                .await
                .map_err(|_| Error::Unavailable)?;
            let content = tokio::task::spawn_blocking(move || {
                let _lease = lease;
                dump(&path, remaining)
            })
            .await
            .map_err(|_| Error::Unavailable)??;
            remaining = remaining
                .checked_sub(content.len())
                .ok_or(Error::SizeLimit)?;
            let temporary = tempfile::tempdir().map_err(|_| Error::Unavailable)?;
            let verify_target = temporary.path().join("rust-pglite-verify");
            let bytes = content.clone();
            let path = verify_target.clone();
            let limit = self.max_bytes.get();
            tokio::task::spawn_blocking(move || extract(&bytes, &path, limit))
                .await
                .map_err(|_| Error::Unavailable)??;
            self.verify(verify_target, &counts).await?;

            let path = part_name(&id);
            let digest = hex::encode(Sha256::digest(&content));
            let detail = BTreeMap::from([
                ("format".into(), Detail::Text(DUMP_FORMAT.into())),
                (
                    "bytes".into(),
                    Detail::Number(serde_json::Number::from(content.len())),
                ),
                ("sha256".into(), Detail::Text(digest.clone())),
                (
                    "tables".into(),
                    Detail::Text(serde_json::to_string(&counts).map_err(|_| Error::Unavailable)?),
                ),
                ("postgresVersion".into(), Detail::Text(version)),
            ]);
            capture.parts.push(Part {
                path: path.clone(),
                content,
                mode: Some(0o600),
                kind: Some("database".into()),
                meta: Some(Metadata::from([
                    ("engine".into(), KIND.into()),
                    ("dataDir".into(), id.clone()),
                    ("format".into(), DUMP_FORMAT.into()),
                    ("sha256".into(), digest),
                ])),
            });
            capture.records.push(ExternalRecord {
                kind: KIND.into(),
                id,
                part: Some(path),
                detail: Some(detail),
            });
        }
        Ok(capture)
    }

    async fn restore(&self, input: ExternalRestore<'_>) -> Result<(), Error> {
        let declared = self
            .declared(input.project_id)
            .await?
            .into_iter()
            .collect::<HashSet<_>>();
        let mut seen = HashSet::new();
        let mut remaining = self.max_bytes.get();
        let mut plans = Vec::new();
        for record in input.records {
            if record.kind != KIND || !seen.insert(&record.id) {
                return Err(Error::InvalidArtifact);
            }
            let fields = record.detail.as_ref().ok_or(Error::InvalidArtifact)?;
            if record.id == MEMORY_DATA_DIR {
                if !declared.contains(&DataDir::Memory)
                    || record.part.is_some()
                    || !matches!(fields.get("durable"), Some(Detail::Boolean(false)))
                {
                    return Err(Error::InvalidArtifact);
                }
                continue;
            }
            let target = PathBuf::from(&record.id);
            if !declared.contains(&DataDir::Folder(target.clone())) {
                return Err(Error::InvalidInput);
            }
            let part = record.part.as_deref().ok_or(Error::MissingPart)?;
            if part != part_name(&record.id) || detail(fields, "format")? != DUMP_FORMAT {
                return Err(Error::InvalidArtifact);
            }
            let Some(Detail::Number(length)) = fields.get("bytes") else {
                return Err(Error::InvalidArtifact);
            };
            let len = length
                .as_u64()
                .filter(|n| *n > 0)
                .ok_or(Error::InvalidArtifact)?;
            let len = usize::try_from(len).map_err(|_| Error::SizeLimit)?;
            remaining = remaining.checked_sub(len).ok_or(Error::SizeLimit)?;
            let counts: Counts = serde_json::from_str(detail(fields, "tables")?)
                .map_err(|_| Error::InvalidArtifact)?;
            let source = (input.part_path)(part)?;
            if !source.is_absolute() || !source.symlink_metadata().is_ok_and(|meta| meta.is_file())
            {
                return Err(Error::UnsafePath);
            }
            let mut data = Vec::new();
            File::open(source)
                .map_err(|_| Error::MissingPart)?
                .take((len as u64).saturating_add(1))
                .read_to_end(&mut data)
                .map_err(|_| Error::InvalidArtifact)?;
            if data.len() != len || hex::encode(Sha256::digest(&data)) != detail(fields, "sha256")?
            {
                return Err(Error::InvalidArtifact);
            }

            let (_, lease) = persistent_directory(&target)
                .await
                .map_err(|_| Error::Unavailable)?;
            require_fresh(&target)?;
            let parent = target.parent().ok_or(Error::UnsafePath)?;
            let staging = tempfile::Builder::new()
                .prefix(".rust-pglite-restore-")
                .tempdir_in(parent)
                .map_err(|_| Error::Unavailable)?;
            let staging_target = staging.path().join("data");
            let place = staging_target.clone();
            let limit = self.max_bytes.get();
            tokio::task::spawn_blocking(move || extract(&data, &place, limit))
                .await
                .map_err(|_| Error::Unavailable)??;
            self.verify(staging_target.clone(), &counts).await?;
            plans.push((target, lease, staging, staging_target));
        }
        for (target, _lease, _staging, staging_target) in plans {
            require_fresh(&target)?;
            let was_empty = target.exists();
            if was_empty {
                fs::remove_dir(&target).map_err(|_| Error::Unavailable)?;
            }
            if fs::rename(&staging_target, &target).is_err() {
                if was_empty {
                    let _ = fs::create_dir(&target);
                }
                return Err(Error::Unavailable);
            }
        }
        Ok(())
    }
}

fn detail<'a>(record: &'a BTreeMap<String, Detail>, field: &str) -> Result<&'a str, Error> {
    match record.get(field) {
        Some(Detail::Text(value)) => Ok(value),
        _ => Err(Error::InvalidArtifact),
    }
}

fn part_name(id: &str) -> String {
    format!(
        "database/pglite/{}.tar.gz",
        utf8_percent_encode(id, PATH_ENCODE)
    )
}

async fn describe(db: &Pglite) -> Result<(String, Counts), Error> {
    let version = db
        .query("SELECT current_setting('server_version') AS v", &[])
        .await
        .map_err(|_| Error::Unavailable)?;
    let Some(Cell::Text(version)) = version.rows.first().and_then(|row| row.get("v")) else {
        return Err(Error::InvalidArtifact);
    };
    let relations = db
        .query(
            r"SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS kind
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE c.relkind IN ('r','S') AND n.nspname <> 'information_schema'
             AND n.nspname NOT LIKE 'pg\_%' ORDER BY 1,2",
            &[],
        )
        .await
        .map_err(|_| Error::Unavailable)?;
    let mut counts = Counts::new();
    for relation in relations.rows {
        let (Some(Cell::Text(schema)), Some(Cell::Text(name)), Some(Cell::Text(kind))) = (
            relation.get("schema"),
            relation.get("name"),
            relation.get("kind"),
        ) else {
            return Err(Error::InvalidArtifact);
        };
        let quote = |part: &str| format!("\"{}\"", part.replace('"', "\"\""));
        let name = format!("{}.{}", quote(schema), quote(name));
        let (key, stmt) = if kind == "S" {
            (
                format!("sequence {name}"),
                format!(
                    "SELECT CASE WHEN is_called THEN last_value::text ELSE 'unused' END AS n FROM {name}"
                ),
            )
        } else {
            (
                name.clone(),
                format!("SELECT count(*)::text AS n FROM {name}"),
            )
        };
        let count = db.query(&stmt, &[]).await.map_err(|_| Error::Unavailable)?;
        let Some(Cell::Text(count)) = count.rows.first().and_then(|row| row.get("n")) else {
            return Err(Error::InvalidArtifact);
        };
        counts.insert(key, count.to_owned());
    }
    Ok((version.to_owned(), counts))
}

fn marker(path: &Path) -> Result<(), Error> {
    if !path
        .join("PG_VERSION")
        .symlink_metadata()
        .is_ok_and(|meta| meta.is_file())
    {
        return Err(Error::InvalidArtifact);
    }
    Ok(())
}

fn require_fresh(path: &Path) -> Result<(), Error> {
    match path.symlink_metadata() {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Ok(meta) if meta.is_dir() => {
            let mut items = fs::read_dir(path).map_err(|_| Error::Unavailable)?;
            if items.next().is_none() {
                Ok(())
            } else {
                Err(Error::InvalidInput)
            }
        }
        _ => Err(Error::InvalidInput),
    }
}

fn dump(path: &Path, max: usize) -> Result<Vec<u8>, Error> {
    let mut pending = vec![path.to_path_buf()];
    let mut used = 1024u64;
    let mut archive = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
    archive.follow_symlinks(false);
    while let Some(directory) = pending.pop() {
        let listed = fs::read_dir(directory).map_err(|_| Error::Unavailable)?;
        for entry in listed {
            let entry = entry.map_err(|_| Error::Unavailable)?;
            let path_type = entry.file_type().map_err(|_| Error::Unavailable)?;
            let child = entry.path();
            let relative = child.strip_prefix(path).map_err(|_| Error::UnsafePath)?;
            if path_type.is_dir() {
                used = used.saturating_add(1024);
                archive
                    .append_dir(relative, &child)
                    .map_err(|_| Error::Unavailable)?;
                pending.push(child);
            } else if path_type.is_file() {
                let mut file = File::open(&child).map_err(|_| Error::Unavailable)?;
                let size = file.metadata().map_err(|_| Error::Unavailable)?.len();
                used = used.saturating_add(size).saturating_add(2048);
                if used > max as u64 {
                    return Err(Error::SizeLimit);
                }
                archive
                    .append_file(relative, &mut file)
                    .map_err(|_| Error::Unavailable)?;
            } else {
                return Err(Error::UnsafePath);
            }
            if used > max as u64 {
                return Err(Error::SizeLimit);
            }
        }
    }
    let bytes = archive
        .into_inner()
        .map_err(|_| Error::Unavailable)?
        .finish()
        .map_err(|_| Error::Unavailable)?;
    if bytes.len() > max {
        return Err(Error::SizeLimit);
    }
    Ok(bytes)
}

/// Validate and extract a `pglite-datadir-tar-gzip` archive into `target`,
/// accepting both relative entries and the leading-slash entries emitted by TypeScript `PGlite.dumpDataDir('gzip')`.
pub fn extract_archive(data: &[u8], target: &Path, max: usize) -> Result<(), Error> {
    extract(data, target, max)
}

struct LimitedReader<R> {
    inner: R,
    remaining: u64,
    exceeded: Rc<std::cell::Cell<bool>>,
}

impl<R: Read> Read for LimitedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.remaining == 0 {
            let mut probe = [0u8; 1];
            let n = self.inner.read(&mut probe)?;
            if n > 0 {
                self.exceeded.set(true);
                return Err(io::Error::other("archive size limit exceeded"));
            }
            return Ok(0);
        }
        let max_len = buf
            .len()
            .min(self.remaining.min(usize::MAX as u64) as usize);
        let n = self.inner.read(&mut buf[..max_len])?;
        self.remaining -= n as u64;
        Ok(n)
    }
}

fn extract(data: &[u8], target: &Path, max: usize) -> Result<(), Error> {
    let exceeded = Rc::new(std::cell::Cell::new(false));
    let map_read_err = |_| {
        if exceeded.get() {
            Error::SizeLimit
        } else {
            Error::InvalidArtifact
        }
    };
    let decoder = LimitedReader {
        inner: MultiGzDecoder::new(data),
        remaining: max as u64,
        exceeded: Rc::clone(&exceeded),
    };
    let mut archive = tar::Archive::new(decoder);
    fs::create_dir(target).map_err(|_| Error::Unavailable)?;
    let mut unique = HashSet::new();
    for entry in archive.entries().map_err(map_read_err)? {
        let mut entry = entry.map_err(map_read_err)?;
        let raw_path = entry.path().map_err(map_read_err)?.into_owned();
        let kind = entry.header().entry_type();
        if !(kind.is_file() || kind.is_dir()) {
            return Err(Error::UnsafePath);
        }
        let mut clean = PathBuf::new();
        let mut components = raw_path.components().peekable();
        // TypeScript PGlite.dumpDataDir('gzip') prefixes every entry with a single leading '/'.
        if matches!(components.peek(), Some(Component::RootDir)) {
            components.next();
        }
        for component in components {
            match component {
                Component::CurDir => {}
                Component::Normal(part) => clean.push(part),
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(Error::UnsafePath);
                }
            }
        }
        if clean.as_os_str().is_empty() {
            if kind.is_dir() {
                continue;
            }
            return Err(Error::UnsafePath);
        }
        if !unique.insert(clean.clone()) {
            return Err(Error::UnsafePath);
        }
        let destination = target.join(&clean);
        if kind.is_dir() {
            fs::create_dir_all(&destination).map_err(|_| Error::InvalidArtifact)?;
        } else {
            if let Some(parent) = destination.parent() {
                fs::create_dir_all(parent).map_err(|_| Error::InvalidArtifact)?;
            }
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&destination)
                .map_err(|_| Error::UnsafePath)?;
            io::copy(&mut entry, &mut file).map_err(map_read_err)?;
        }
    }
    let mut decoder = archive.into_inner();
    io::copy(&mut decoder, &mut io::sink()).map_err(map_read_err)?;
    if exceeded.get() {
        return Err(Error::SizeLimit);
    }
    marker(target)
}
