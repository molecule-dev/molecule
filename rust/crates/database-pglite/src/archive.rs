//! Capture and re-open checkpointed PGlite data directories, with live-pool quiesce coordination.

use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Read},
    num::NonZeroUsize,
    path::{Component, Path, PathBuf},
    rc::Rc,
    sync::Arc,
    time::Duration,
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
use tokio::{
    sync::{OwnedRwLockReadGuard, RwLock},
    time,
};

use crate::{
    Config, DataDirDump, InstanceLease, InstanceRegistry, Pglite, PgliteCore, PgliteRegistry,
    global_registry, persistent_directory,
};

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
pub type Counts = BTreeMap<String, String>;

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

/// Resolve a folder path to the same canonical key used by [`InstanceRegistry`] without
/// creating missing directories on disk.
pub fn canonical_lookup_key(path: &Path) -> Option<String> {
    let name = path.file_name()?;
    let parent = path.parent()?;
    if let Ok(canonical_parent) = fs::canonicalize(parent) {
        return canonical_parent.join(name).to_str().map(str::to_owned);
    }
    path.to_str().map(str::to_owned)
}

#[async_trait]
pub trait DataDirectories: Send + Sync {
    async fn directories(&self, project: &str) -> Result<Vec<DataDir>, Error>;
}

/// Handle to a joined live in-process PGlite instance that can be quiesced and dumped without
/// closing the application's pool.
#[async_trait]
pub trait LivePoolHandle: Send + Sync {
    async fn dump_data_dir(&self, max_bytes: usize) -> Result<DataDirDump, Error>;
    async fn release(&self);
}

/// Coordinates archive capture and restore with live in-process PGlite pools.
#[async_trait]
pub trait LivePoolCoordinator: Send + Sync {
    async fn join_live(&self, canonical_dir: &str) -> Option<Box<dyn LivePoolHandle>>;
    fn is_open(&self, canonical_dir: &str) -> bool;
}

/// Verifies an extracted PGlite data directory matches its captured table and sequence counts.
#[async_trait]
pub trait ArchiveVerifier: Send + Sync {
    async fn verify(&self, directory: PathBuf, counts: &Counts) -> Result<(), Error>;
}

struct RegistryLiveHandle {
    lease: InstanceLease<PgliteCore>,
}

#[async_trait]
impl LivePoolHandle for RegistryLiveHandle {
    async fn dump_data_dir(&self, max_bytes: usize) -> Result<DataDirDump, Error> {
        self.lease
            .get()
            .dump_data_dir(max_bytes)
            .await
            .map_err(|error| {
                if error.code() == Some("SIZE_LIMIT") {
                    Error::SizeLimit
                } else {
                    Error::Unavailable
                }
            })
    }

    async fn release(&self) {
        let _ = self
            .lease
            .release(|core| async move {
                let _ = core.stop_retaining_lease().await;
            })
            .await;
    }
}

#[async_trait]
impl LivePoolCoordinator for PgliteRegistry {
    async fn join_live(&self, canonical_dir: &str) -> Option<Box<dyn LivePoolHandle>> {
        self.join_if_open(canonical_dir)
            .map(|lease| Box::new(RegistryLiveHandle { lease }) as Box<dyn LivePoolHandle>)
    }

    fn is_open(&self, canonical_dir: &str) -> bool {
        PgliteRegistry::is_open(self, canonical_dir)
    }
}

/// Reusable quiesce-coordinated live instance wrapper for deterministic archive coordination
/// over any [`Database`] implementation backed by an on-disk data directory.
pub struct QuiescedLiveInstance<D> {
    database: Arc<D>,
    quiesce: Arc<RwLock<()>>,
    data_dir: PathBuf,
    acquire_timeout: Duration,
}

impl<D: Database + 'static> QuiescedLiveInstance<D> {
    pub fn new(database: Arc<D>, data_dir: PathBuf, acquire_timeout: Duration) -> Self {
        Self {
            database,
            quiesce: Arc::new(RwLock::new(())),
            data_dir,
            acquire_timeout,
        }
    }

    /// Acquire a shared read lease representing an in-flight query or open transaction.
    /// Live dumps wait until all active read leases drop (or fail after `acquire_timeout`).
    pub async fn acquire_operation(&self) -> Result<OwnedRwLockReadGuard<()>, Error> {
        time::timeout(self.acquire_timeout, self.quiesce.clone().read_owned())
            .await
            .map_err(|_| Error::Unavailable)
    }

    /// Quiesce active operations, count tables/sequences, run `CHECKPOINT`, and capture a
    /// gzipped tar archive of the data directory without closing the live database.
    pub async fn dump_data_dir(&self, max_bytes: usize) -> Result<DataDirDump, Error> {
        let _quiesce = time::timeout(self.acquire_timeout, self.quiesce.clone().write_owned())
            .await
            .map_err(|_| Error::Unavailable)?;
        let (postgres_version, tables) = describe_database(self.database.as_ref()).await?;
        self.database
            .query("CHECKPOINT", &[])
            .await
            .map_err(|_| Error::Unavailable)?;
        let path = self.data_dir.clone();
        let bytes = tokio::task::spawn_blocking(move || dump(&path, max_bytes))
            .await
            .map_err(|_| Error::Unavailable)??;
        Ok(DataDirDump {
            bytes,
            tables,
            postgres_version,
        })
    }
}

struct QuiescedLeaseHandle<D: Database + 'static> {
    lease: InstanceLease<QuiescedLiveInstance<D>>,
}

#[async_trait]
impl<D: Database + 'static> LivePoolHandle for QuiescedLeaseHandle<D> {
    async fn dump_data_dir(&self, max_bytes: usize) -> Result<DataDirDump, Error> {
        self.lease.get().dump_data_dir(max_bytes).await
    }

    async fn release(&self) {
        let _ = self
            .lease
            .release(|instance| async move {
                instance.database.close().await;
            })
            .await;
    }
}

#[async_trait]
impl<D: Database + 'static> LivePoolCoordinator for Arc<InstanceRegistry<QuiescedLiveInstance<D>>> {
    async fn join_live(&self, canonical_dir: &str) -> Option<Box<dyn LivePoolHandle>> {
        self.join_if_open(canonical_dir)
            .map(|lease| Box::new(QuiescedLeaseHandle { lease }) as Box<dyn LivePoolHandle>)
    }

    fn is_open(&self, canonical_dir: &str) -> bool {
        InstanceRegistry::is_open(self, canonical_dir)
    }
}

/// Archives persistent PGlite folders (coordinating with live in-process pools when open, or
/// opening offline folders cleanly) and records volatile `memory://` declarations explicitly.
pub struct PgliteArchive {
    directories: Arc<dyn DataDirectories>,
    engine: Config,
    max_bytes: NonZeroUsize,
    coordinator: Arc<dyn LivePoolCoordinator>,
    verifier: Option<Arc<dyn ArchiveVerifier>>,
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
            coordinator: Arc::new(global_registry().clone()),
            verifier: None,
        }
    }

    /// Override the live-pool coordinator used to join open instances and guard restores.
    pub fn with_coordinator(mut self, coordinator: Arc<dyn LivePoolCoordinator>) -> Self {
        self.coordinator = coordinator;
        self
    }

    /// Override the post-extract archive verifier (defaults to reopening with the PGlite engine).
    pub fn with_verifier(mut self, verifier: Arc<dyn ArchiveVerifier>) -> Self {
        self.verifier = Some(verifier);
        self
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
        if let Some(verifier) = &self.verifier {
            return verifier.verify(directory, counts).await;
        }
        let pool = self.open(directory).await?;
        let observed = describe_database(&pool).await?.1;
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
            let lookup_key = canonical_lookup_key(&path).unwrap_or_else(|| id.clone());

            let (version, counts, content) =
                if let Some(live) = self.coordinator.join_live(&lookup_key).await {
                    let result = live.dump_data_dir(remaining).await;
                    live.release().await;
                    let dumped = result?;
                    (dumped.postgres_version, dumped.tables, dumped.bytes)
                } else {
                    let database = self.open(path.clone()).await?;
                    let (version, counts) = describe_database(&database).await?;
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
                    (version, counts, content)
                };

            remaining = remaining
                .checked_sub(content.len())
                .ok_or(Error::SizeLimit)?;
            let temporary = tempfile::tempdir().map_err(|_| Error::Unavailable)?;
            let verify_target = temporary.path().join("rust-pglite-verify");
            let bytes = content.clone();
            let verify_path = verify_target.clone();
            let limit = self.max_bytes.get();
            tokio::task::spawn_blocking(move || extract(&bytes, &verify_path, limit))
                .await
                .map_err(|_| Error::Unavailable)??;
            self.verify(verify_target, &counts).await?;

            let part_path = part_name(&id);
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
                path: part_path.clone(),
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
                part: Some(part_path),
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

            // Refuse to restore into a directory held open by an in-process pool (JoinedInstanceError parity).
            if let Some(lookup_key) = canonical_lookup_key(&target)
                && self.coordinator.is_open(&lookup_key)
            {
                return Err(Error::InvalidInput);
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
            if let Some(lookup_key) = canonical_lookup_key(&target)
                && self.coordinator.is_open(&lookup_key)
            {
                return Err(Error::InvalidInput);
            }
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

pub(crate) async fn describe_database(db: &dyn Database) -> Result<(String, Counts), Error> {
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
