//! PostgreSQL custom archives for databases explicitly owned by a project.

mod connection;

use std::{
    collections::{HashMap, HashSet},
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
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

pub const KIND: &str = "postgresql";
const DEADLINE: Duration = Duration::from_secs(30 * 60);
const MAGIC: &[u8] = b"PGDMP";

#[async_trait]
pub trait DatabaseUrls: Send + Sync {
    async fn database_urls(&self, project_id: &str) -> Result<Vec<String>, Error>;
}

pub struct PostgresState {
    urls: Arc<dyn DatabaseUrls>,
    max_dump_bytes: NonZeroUsize,
    dump: PathBuf,
    restore: PathBuf,
}

impl PostgresState {
    pub fn new(urls: Arc<dyn DatabaseUrls>, max_dump_bytes: NonZeroUsize) -> Self {
        Self {
            urls,
            max_dump_bytes,
            dump: "pg_dump".into(),
            restore: "pg_restore".into(),
        }
    }

    /// Override the executable locations when the deployment manages PostgreSQL tools separately.
    pub fn with_tools(mut self, dump: PathBuf, restore: PathBuf) -> Result<Self, Error> {
        if !dump.is_absolute() || !restore.is_absolute() {
            return Err(Error::InvalidInput);
        }
        self.dump = dump;
        self.restore = restore;
        Ok(self)
    }

    async fn declared(&self, project: &str) -> Result<Vec<Connection>, Error> {
        let urls = self.urls.database_urls(project).await?;
        let connections = urls
            .iter()
            .map(|url| Connection::parse(url))
            .collect::<Result<Vec<_>, _>>()?;
        let mut seen = HashSet::new();
        if connections.iter().any(|c| !seen.insert(&c.database)) {
            return Err(Error::DuplicatePath);
        }
        Ok(connections)
    }

    async fn dump(&self, connection: &Connection) -> Result<Vec<u8>, Error> {
        let maximum = self.max_dump_bytes.get();
        timeout(DEADLINE, async {
            let mut child = connection
                .command(&self.dump)
                .args([
                    "--format=custom",
                    "--no-owner",
                    "--no-privileges",
                    "--no-password",
                    "--dbname",
                ])
                .arg(connection.database_dsn())
                .stdout(Stdio::piped())
                .spawn()
                .map_err(|_| Error::Unavailable)?;
            let mut stdout = child.stdout.take().ok_or(Error::Unavailable)?;
            let mut bytes = Vec::new();
            (&mut stdout)
                .take((maximum as u64).saturating_add(1))
                .read_to_end(&mut bytes)
                .await
                .map_err(|_| Error::Unavailable)?;
            if bytes.len() > maximum {
                return Err(Error::SizeLimit);
            }
            if !child
                .wait()
                .await
                .map_err(|_| Error::Unavailable)?
                .success()
            {
                return Err(Error::Unavailable);
            }
            if !bytes.starts_with(MAGIC) || bytes.len() <= MAGIC.len() {
                return Err(Error::InvalidArtifact);
            }
            Ok(bytes)
        })
        .await
        .map_err(|_| Error::Unavailable)?
    }

    async fn restore_one(&self, connection: &Connection, file: std::fs::File) -> Result<(), Error> {
        let mut command = connection.command(&self.restore);
        command
            .args([
                "--clean",
                "--if-exists",
                "--no-owner",
                "--no-privileges",
                "--no-password",
                "--single-transaction",
                "--exit-on-error",
                "--dbname",
            ])
            .arg(connection.database_dsn())
            .stdin(Stdio::from(file));
        run(&mut command).await
    }

    async fn validate_archive(&self, file: tokio::fs::File) -> Result<std::fs::File, Error> {
        use tokio::io::AsyncSeekExt;

        let mut file = file;
        let metadata = file.metadata().await.map_err(|_| Error::Unavailable)?;
        if !metadata.is_file() || metadata.len() <= MAGIC.len() as u64 {
            return Err(Error::InvalidArtifact);
        }
        if metadata.len() > self.max_dump_bytes.get() as u64 {
            return Err(Error::SizeLimit);
        }
        let mut magic = [0; MAGIC.len()];
        file.read_exact(&mut magic)
            .await
            .map_err(|_| Error::InvalidArtifact)?;
        if magic != MAGIC {
            return Err(Error::InvalidArtifact);
        }
        file.rewind().await.map_err(|_| Error::Unavailable)?;
        let clone = file
            .try_clone()
            .await
            .map_err(|_| Error::Unavailable)?
            .into_std()
            .await;
        let mut command = connection::tool(&self.restore);
        command.arg("--list").stdin(Stdio::from(clone));
        run(&mut command)
            .await
            .map_err(|_| Error::InvalidArtifact)?;
        file.rewind().await.map_err(|_| Error::Unavailable)?;
        Ok(file.into_std().await)
    }
}

#[async_trait]
impl ExternalStateProvider for PostgresState {
    fn kind(&self) -> &str {
        KIND
    }

    async fn capture(&self, input: CaptureInput<'_>) -> Result<ExternalCapture, Error> {
        let mut capture = ExternalCapture::default();
        for connection in self.declared(input.project_id).await? {
            let content = self.dump(&connection).await?;
            let database = connection.database;
            let path = part_path(&database);
            capture.parts.push(Part {
                path: path.clone(),
                content,
                mode: Some(0o600),
                kind: Some("database".into()),
                meta: Some(Metadata::from([
                    ("engine".into(), KIND.into()),
                    ("database".into(), database.clone()),
                ])),
            });
            capture.records.push(ExternalRecord {
                kind: KIND.into(),
                id: database,
                part: Some(path),
                detail: None,
            });
        }
        Ok(capture)
    }

    async fn restore(&self, input: ExternalRestore<'_>) -> Result<(), Error> {
        let declared = self.declared(input.project_id).await?;
        let targets: HashMap<_, _> = declared.iter().map(|c| (c.database.as_str(), c)).collect();
        let mut seen = HashSet::new();
        let mut ready = Vec::new();
        for record in input.records {
            if record.kind != KIND || !seen.insert(&record.id) {
                return Err(Error::InvalidInput);
            }
            let target = targets.get(record.id.as_str()).ok_or(Error::InvalidInput)?;
            let name = record.part.as_deref().ok_or(Error::MissingPart)?;
            if name != part_path(&record.id) {
                return Err(Error::InvalidArtifact);
            }
            let path = (input.part_path)(name)?;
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
            ready.push((*target, self.validate_archive(file).await?));
        }
        for (target, file) in ready {
            self.restore_one(target, file).await?;
        }
        Ok(())
    }
}

async fn run(command: &mut Command) -> Result<(), Error> {
    if timeout(DEADLINE, command.status())
        .await
        .map_err(|_| Error::Unavailable)?
        .map_err(|_| Error::Unavailable)?
        .success()
    {
        Ok(())
    } else {
        Err(Error::Unavailable)
    }
}
