//! Consistent MySQL schema and data snapshots of databases explicitly declared by a project.

mod connection;

use std::{
    collections::{HashMap, HashSet},
    io::SeekFrom,
    num::NonZeroUsize,
    path::PathBuf,
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use connection::{Connection, part_path};
use molecule_api::project_archive::{
    CaptureInput, Error, ExternalCapture, ExternalRecord, ExternalRestore, ExternalStateProvider,
    Metadata, Part,
};
use molecule_api_project_archive_process::{capture, finish};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

pub const KIND: &str = "mysql";
const DEADLINE: Duration = Duration::from_secs(30 * 60);
const HEADERS: &[&[u8]] = &[
    b"-- MySQL dump",
    b"-- MariaDB dump",
    b"/*!999999\\- enable the sandbox mode */",
];
const MAX_HEADER_LEN: usize = 39;
const FOOTER: &[u8] = b"-- Dump completed on";

#[async_trait]
pub trait DatabaseUrls: Send + Sync {
    async fn database_urls(&self, project_id: &str) -> Result<Vec<String>, Error>;
}

pub struct MysqlState {
    urls: Arc<dyn DatabaseUrls>,
    maximum: NonZeroUsize,
    dump: PathBuf,
    restore: PathBuf,
}

impl MysqlState {
    pub fn new(urls: Arc<dyn DatabaseUrls>, maximum: NonZeroUsize) -> Self {
        Self {
            urls,
            maximum,
            dump: "mysqldump".into(),
            restore: "mysql".into(),
        }
    }

    pub fn with_tools(mut self, dump: PathBuf, restore: PathBuf) -> Result<Self, Error> {
        if !dump.is_absolute() || !restore.is_absolute() {
            return Err(Error::InvalidInput);
        }
        self.dump = dump;
        self.restore = restore;
        Ok(self)
    }

    async fn declared(&self, project_id: &str) -> Result<Vec<Connection>, Error> {
        let urls = self.urls.database_urls(project_id).await?;
        let connections = urls
            .iter()
            .map(|url| Connection::parse(url))
            .collect::<Result<Vec<_>, _>>()?;
        let mut names = HashSet::new();
        if connections.iter().any(|url| !names.insert(&url.database)) {
            return Err(Error::DuplicatePath);
        }
        Ok(connections)
    }

    async fn dump(&self, connection: &Connection) -> Result<Vec<u8>, Error> {
        let mut command = connection.command(&self.dump);
        command
            .args([
                "--single-transaction",
                "--routines",
                "--triggers",
                "--events",
                "--no-tablespaces",
                "--set-gtid-purged=OFF",
                "--hex-blob",
                "--",
            ])
            .arg(&connection.database);
        let sql = capture(command, self.maximum.get(), DEADLINE).await?;
        if !has_header(&sql) || !has_footer(&sql) {
            return Err(Error::InvalidArtifact);
        }
        Ok(sql)
    }

    async fn replay(&self, connection: &Connection, file: std::fs::File) -> Result<(), Error> {
        let mut command = connection.command(&self.restore);
        command
            .args([
                "--batch",
                "--binary-mode",
                "--one-database",
                "--local-infile=0",
                "--skip-reconnect",
                "--",
            ])
            .arg(&connection.database)
            .stdin(Stdio::from(file));
        finish(&mut command, DEADLINE).await
    }
}

#[async_trait]
impl ExternalStateProvider for MysqlState {
    fn kind(&self) -> &str {
        KIND
    }

    async fn capture(&self, input: CaptureInput<'_>) -> Result<ExternalCapture, Error> {
        let mut result = ExternalCapture::default();
        for connection in self.declared(input.project_id).await? {
            let sql = self.dump(&connection).await?;
            let database = connection.database;
            let path = part_path(&database);
            result.parts.push(Part {
                path: path.clone(),
                content: sql,
                mode: Some(0o600),
                kind: Some("database".into()),
                meta: Some(Metadata::from([
                    ("engine".into(), KIND.into()),
                    ("database".into(), database.clone()),
                ])),
            });
            result.records.push(ExternalRecord {
                kind: KIND.into(),
                id: database,
                part: Some(path),
                detail: None,
            });
        }
        Ok(result)
    }

    async fn restore(&self, input: ExternalRestore<'_>) -> Result<(), Error> {
        let declared = self.declared(input.project_id).await?;
        let targets: HashMap<_, _> = declared
            .iter()
            .map(|target| (target.database.as_str(), target))
            .collect();
        let mut seen = HashSet::new();
        let mut plan = Vec::new();
        for record in input.records {
            if record.kind != KIND || !seen.insert(&record.id) {
                return Err(Error::InvalidInput);
            }
            let connection = targets.get(record.id.as_str()).ok_or(Error::InvalidInput)?;
            let part = record.part.as_deref().ok_or(Error::MissingPart)?;
            if part != part_path(&record.id) {
                return Err(Error::InvalidArtifact);
            }
            let path = (input.part_path)(part)?;
            if !path.is_absolute() {
                return Err(Error::UnsafePath);
            }
            let metadata = tokio::fs::symlink_metadata(&path)
                .await
                .map_err(|_| Error::MissingPart)?;
            if !metadata.is_file() {
                return Err(Error::UnsafePath);
            }
            let file = tokio::fs::File::open(path)
                .await
                .map_err(|_| Error::Unavailable)?;
            plan.push((*connection, validate(file, self.maximum.get()).await?));
        }
        for (connection, file) in plan {
            self.replay(connection, file).await?;
        }
        Ok(())
    }
}

async fn validate(mut file: tokio::fs::File, maximum: usize) -> Result<std::fs::File, Error> {
    let meta = file.metadata().await.map_err(|_| Error::Unavailable)?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(Error::InvalidArtifact);
    }
    if meta.len() > maximum as u64 {
        return Err(Error::SizeLimit);
    }
    let prefix_len = usize::try_from(meta.len().min(MAX_HEADER_LEN as u64))
        .map_err(|_| Error::InvalidArtifact)?;
    let mut prefix = vec![0; prefix_len];
    file.read_exact(&mut prefix)
        .await
        .map_err(|_| Error::InvalidArtifact)?;
    if !has_header(&prefix) {
        return Err(Error::InvalidArtifact);
    }
    let end = meta.len().saturating_sub(512);
    file.seek(SeekFrom::Start(end))
        .await
        .map_err(|_| Error::Unavailable)?;
    let mut footer = Vec::new();
    (&mut file)
        .take(513)
        .read_to_end(&mut footer)
        .await
        .map_err(|_| Error::InvalidArtifact)?;
    if !has_footer(&footer) {
        return Err(Error::InvalidArtifact);
    }
    file.rewind().await.map_err(|_| Error::Unavailable)?;
    Ok(file.into_std().await)
}

fn has_header(sql: &[u8]) -> bool {
    HEADERS.iter().any(|header| sql.starts_with(header))
}

fn has_footer(sql: &[u8]) -> bool {
    sql.rsplit(|byte| *byte == b'\n')
        .find(|line| !line.iter().all(u8::is_ascii_whitespace))
        .is_some_and(|line| line.starts_with(FOOTER))
}
