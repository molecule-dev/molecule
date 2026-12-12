//! Cloudflare D1 project archives using the owning engine's Wrangler export and execute commands.

use std::{
    collections::HashSet,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::project_archive::{
    CaptureInput, Error, ExternalCapture, ExternalRecord, ExternalRestore, ExternalStateProvider,
    Metadata, Part,
};
use molecule_api_project_archive_process::{command, finish};
use tokio::{
    fs::{self, File},
    io::AsyncReadExt,
    process::Command,
};

pub const KIND: &str = "d1";
const DEADLINE: Duration = Duration::from_secs(30 * 60);

#[async_trait]
pub trait DatabaseNames: Send + Sync {
    async fn database_names(&self, project_id: &str) -> Result<Vec<String>, Error>;
}

#[derive(Clone, Debug, Default)]
pub enum Target {
    #[default]
    Remote,
    Local,
}

pub struct D1State {
    names: Arc<dyn DatabaseNames>,
    maximum: NonZeroUsize,
    wrangler: PathBuf,
    config: Option<PathBuf>,
    wrangler_args: Vec<String>,
    target: Target,
}

impl D1State {
    pub fn new(names: Arc<dyn DatabaseNames>, maximum: NonZeroUsize) -> Self {
        Self {
            names,
            maximum,
            wrangler: "wrangler".into(),
            config: None,
            wrangler_args: Vec::new(),
            target: Target::Remote,
        }
    }

    pub fn with_wrangler(mut self, program: PathBuf) -> Result<Self, Error> {
        if !program.is_absolute() {
            return Err(Error::InvalidInput);
        }
        self.wrangler = program;
        Ok(self)
    }

    pub fn with_config(mut self, config: PathBuf) -> Result<Self, Error> {
        if !config.is_absolute() {
            return Err(Error::InvalidInput);
        }
        self.config = Some(config);
        Ok(self)
    }

    pub fn with_wrangler_args<I, S>(mut self, args: I) -> Result<Self, Error>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut validated = Vec::new();
        for arg in args {
            let arg = arg.into();
            if arg.is_empty() || arg.bytes().any(|byte| byte < 0x20 || byte == 0x7f) {
                return Err(Error::InvalidInput);
            }
            validated.push(arg);
        }
        self.wrangler_args = validated;
        Ok(self)
    }

    pub fn with_target(mut self, target: Target) -> Result<Self, Error> {
        self.target = target;
        Ok(self)
    }

    async fn names(&self, project_id: &str) -> Result<Vec<String>, Error> {
        let names = self.names.database_names(project_id).await?;
        let mut seen = HashSet::new();
        for name in &names {
            if name.is_empty()
                || name.len() > 64
                || name.starts_with('-')
                || !name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            {
                return Err(Error::InvalidInput);
            }
            if !seen.insert(name) {
                return Err(Error::DuplicatePath);
            }
        }
        Ok(names)
    }

    fn wrangler(&self, operation: &str, name: &str, work: &Path) -> Command {
        let mut command = command(&self.wrangler);
        command
            .current_dir(work)
            .env("WRANGLER_SEND_METRICS", "false")
            .env("WRANGLER_LOG_PATH", work.join("wrangler.log"))
            .env("XDG_CONFIG_HOME", work)
            .args(["d1", operation, name]);
        if let Some(config) = &self.config {
            command.arg("--config").arg(config);
        }
        match &self.target {
            Target::Remote => {
                command.arg("--remote");
                if operation == "execute" {
                    command.arg("-y");
                }
                for key in ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] {
                    if let Some(value) = std::env::var_os(key) {
                        command.env(key, value);
                    }
                }
            }
            Target::Local => {
                command.arg("--local");
            }
        }
        command.args(&self.wrangler_args);
        command
    }
}

#[async_trait]
impl ExternalStateProvider for D1State {
    fn kind(&self) -> &str {
        KIND
    }

    async fn capture(&self, input: CaptureInput<'_>) -> Result<ExternalCapture, Error> {
        let names = self.names(input.project_id).await?;
        let mut archive = ExternalCapture::default();
        if names.is_empty() {
            return Ok(archive);
        }
        let directory = fs::canonicalize(input.work_dir)
            .await
            .map_err(|_| Error::Unavailable)?;
        let work = tempfile::tempdir_in(directory).map_err(|_| Error::Unavailable)?;
        let mut remaining = self.maximum.get();
        for name in names {
            let dump = work.path().join(format!("{name}.sql"));
            let mut command = self.wrangler("export", &name, work.path());
            command.arg("--output").arg(&dump);
            finish(&mut command, DEADLINE).await?;
            let content = sql_file(&dump, remaining).await?;
            remaining -= content.len();
            let path = part_path(&name);
            archive.parts.push(Part {
                path: path.clone(),
                content,
                mode: Some(0o600),
                kind: Some("database".into()),
                meta: Some(Metadata::from([
                    ("engine".into(), KIND.into()),
                    ("source".into(), name.clone()),
                ])),
            });
            archive.records.push(ExternalRecord {
                kind: KIND.into(),
                id: name,
                part: Some(path),
                detail: None,
            });
        }
        Ok(archive)
    }

    async fn restore(&self, input: ExternalRestore<'_>) -> Result<(), Error> {
        let names = self.names(input.project_id).await?;
        let targets: HashSet<_> = names.iter().map(String::as_str).collect();
        if input.records.is_empty() {
            return Ok(());
        }
        let work = tempfile::tempdir().map_err(|_| Error::Unavailable)?;
        let mut seen = HashSet::new();
        let mut plan = Vec::new();
        let mut remaining = self.maximum.get();
        for record in input.records {
            if record.kind != KIND
                || !targets.contains(record.id.as_str())
                || !seen.insert(&record.id)
            {
                return Err(Error::InvalidInput);
            }
            let part = record.part.as_deref().ok_or(Error::MissingPart)?;
            if part != part_path(&record.id) {
                return Err(Error::InvalidArtifact);
            }
            let original = (input.part_path)(part)?;
            let contents = sql_file(&original, remaining).await?;
            remaining -= contents.len();
            let copy = work.path().join(format!("{}.sql", record.id));
            fs::write(&copy, contents)
                .await
                .map_err(|_| Error::Unavailable)?;
            plan.push((&record.id, copy));
        }
        for (name, path) in plan {
            let mut command = self.wrangler("execute", name, work.path());
            command.arg("--file").arg(path);
            finish(&mut command, DEADLINE).await?;
        }
        Ok(())
    }
}

fn part_path(name: &str) -> String {
    format!("database/d1/{name}.sql")
}

async fn sql_file(path: &Path, maximum: usize) -> Result<Vec<u8>, Error> {
    if !path.is_absolute() {
        return Err(Error::UnsafePath);
    }
    let metadata = fs::symlink_metadata(path)
        .await
        .map_err(|_| Error::MissingPart)?;
    if !metadata.is_file() {
        return Err(Error::UnsafePath);
    }
    if metadata.len() > maximum as u64 {
        return Err(Error::SizeLimit);
    }
    let mut bytes = Vec::new();
    File::open(path)
        .await
        .map_err(|_| Error::Unavailable)?
        .take((maximum as u64).saturating_add(1))
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| Error::Unavailable)?;
    if bytes.len() > maximum {
        return Err(Error::SizeLimit);
    }
    if bytes.len() as u64 != metadata.len() {
        return Err(Error::InvalidArtifact);
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| Error::InvalidArtifact)?;
    if text.trim().is_empty() || bytes.contains(&0) {
        return Err(Error::InvalidArtifact);
    }
    Ok(bytes)
}
