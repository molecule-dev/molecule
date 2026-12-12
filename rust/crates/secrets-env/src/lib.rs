//! Layered .env files with redacted reads and atomic, private persistence.

use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs::{self, OpenOptions},
    io::{self, ErrorKind, Write},
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
};

use async_trait::async_trait;
use fs2::FileExt;
use indexmap::IndexMap;
use molecule_api::{
    http::HttpError,
    secrets::{SecretError, SecretValue, SecretValues, SecretsProvider, environment},
};
use uuid::Uuid;

type Layer = IndexMap<String, SecretValue>;
pub type Environment = Arc<dyn Fn(&str) -> Option<SecretValue> + Send + Sync>;

pub struct Options {
    pub layers: Vec<PathBuf>,
    pub prefer_files: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            layers: vec![".env".into()],
            prefer_files: false,
        }
    }
}

#[derive(Clone)]
pub struct Env {
    layers: Arc<[PathBuf]>,
    prefer_files: bool,
    environment: Environment,
    updates: Arc<RwLock<BTreeMap<String, Option<SecretValue>>>>,
}

impl Env {
    pub fn new(options: Options) -> Result<Self, SecretError> {
        Self::with_environment(options, Arc::new(environment))
    }

    pub fn with_environment(
        options: Options,
        environment: Environment,
    ) -> Result<Self, SecretError> {
        if options
            .layers
            .iter()
            .any(|layer| layer.file_name().is_none())
        {
            return Err(HttpError::InvalidConfiguration.into());
        }
        Ok(Self {
            layers: options.layers.into(),
            prefer_files: options.prefer_files,
            environment,
            updates: Arc::new(RwLock::new(BTreeMap::new())),
        })
    }

    fn fallback_value(&self, key: &str) -> Option<SecretValue> {
        if !valid_key(key) {
            return None;
        }
        self.updates
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(key)
            .cloned()
            .unwrap_or_else(|| (self.environment)(key))
    }

    fn select(&self, key: &str, file: &Layer) -> Option<SecretValue> {
        if self.prefer_files {
            return file.get(key).cloned().or_else(|| self.fallback_value(key));
        }
        self.fallback_value(key).or_else(|| file.get(key).cloned())
    }

    async fn read(&self) -> Result<Layer, SecretError> {
        let layers = self.layers.clone();
        tokio::task::spawn_blocking(move || {
            let mut merged = Layer::new();
            for path in layers.iter() {
                merged.extend(read_optional(path)?);
            }
            Ok(merged)
        })
        .await
        .map_err(|_| SecretError::from(HttpError::Unavailable))?
    }

    async fn update(&self, key: &str, value: Option<SecretValue>) -> Result<(), SecretError> {
        if !valid_key(key)
            || value
                .as_ref()
                .is_some_and(|value| value.expose().contains('\0'))
        {
            return Err(HttpError::InvalidRequest.into());
        }
        let config = self
            .layers
            .last()
            .ok_or(HttpError::InvalidConfiguration)?
            .clone();
        let updates = self.updates.clone();
        let key = key.to_owned();
        tokio::task::spawn_blocking(move || {
            let path = writable_path(&config)?;
            let directory = path
                .parent()
                .filter(|path| !path.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            let mut lock_name =
                OsString::from(path.file_name().ok_or(HttpError::InvalidConfiguration)?);
            lock_name.push(".rust-lock");
            let lock = open_private(&directory.join(lock_name), false)
                .map_err(|_| HttpError::Unavailable)?;
            FileExt::lock_exclusive(&lock).map_err(|_| HttpError::Unavailable)?;
            let mut data = read_optional(&path)?;
            if let Some(value) = value.as_ref() {
                data.insert(key.clone(), value.clone());
            } else {
                data.shift_remove(&key);
            }
            let temporary = directory.join(format!(".rust-env-{}.tmp", Uuid::new_v4()));
            let saved = save(&path, &temporary, &data);
            if saved.is_err() {
                let _ = fs::remove_file(&temporary);
            }
            saved?;
            updates
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(key, value);
            Ok(())
        })
        .await
        .map_err(|_| SecretError::from(HttpError::Unavailable))?
    }
}

#[async_trait]
impl SecretsProvider for Env {
    fn name(&self) -> &'static str {
        "env"
    }

    async fn get(&self, key: &str) -> Result<Option<SecretValue>, SecretError> {
        if !self.prefer_files {
            if let Some(value) = self.fallback_value(key) {
                return Ok(Some(value));
            }
        }
        Ok(self.select(key, &self.read().await?))
    }

    async fn get_many(&self, keys: &[String]) -> Result<SecretValues, SecretError> {
        let file = self.read().await?;
        Ok(keys
            .iter()
            .map(|key| (key.clone(), self.select(key, &file)))
            .collect())
    }

    async fn set(&self, key: &str, value: &SecretValue) -> Result<(), SecretError> {
        self.update(key, Some(value.clone())).await
    }

    async fn delete(&self, key: &str) -> Result<(), SecretError> {
        self.update(key, None).await
    }

    async fn is_available(&self) -> bool {
        true
    }
}

fn read_optional(path: &Path) -> Result<Layer, SecretError> {
    match fs::read_to_string(path) {
        Ok(raw) => Ok(parse(&raw)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Layer::new()),
        Err(_) => Err(HttpError::Unavailable.into()),
    }
}

fn writable_path(config: &Path) -> Result<PathBuf, SecretError> {
    let target = match fs::symlink_metadata(config) {
        Ok(_) => fs::canonicalize(config).map_err(|_| HttpError::Unavailable)?,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(config.to_owned()),
        Err(_) => return Err(HttpError::Unavailable.into()),
    };
    if !fs::metadata(&target).is_ok_and(|metadata| metadata.is_file()) {
        return Err(HttpError::Unavailable.into());
    }
    // Renaming can succeed against a read-only target when its parent is writable.
    // Require permission to modify the configured file before replacing it.
    OpenOptions::new()
        .write(true)
        .open(&target)
        .map_err(|_| HttpError::Unavailable)?;
    Ok(target)
}

fn valid_key(key: &str) -> bool {
    key.as_bytes()
        .first()
        .is_some_and(|first| first.is_ascii_alphabetic() || *first == b'_')
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

fn parse(raw: &str) -> Layer {
    raw.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| {
            let (key, value) = line.split_once('=')?;
            let name = key.trim();
            if !valid_key(name) {
                return None;
            }
            let value = value.trim();
            let decoded = if let Some(quoted) = value
                .strip_prefix('"')
                .and_then(|rest| rest.strip_suffix('"'))
            {
                unescape(quoted)
            } else if let Some(quoted) = value
                .strip_prefix('\'')
                .and_then(|rest| rest.strip_suffix('\''))
            {
                quoted.to_owned()
            } else {
                value.to_owned()
            };
            Some((name.to_owned(), SecretValue::new(decoded)))
        })
        .collect()
}

fn unescape(text: &str) -> String {
    let mut output = String::new();
    let mut input = text.chars().peekable();
    while let Some(character) = input.next() {
        if character == '\\' {
            let decoded = match input.peek() {
                Some('n') => Some('\n'),
                Some('r') => Some('\r'),
                Some('t') => Some('\t'),
                Some('"') => Some('"'),
                Some('\\') => Some('\\'),
                _ => None,
            };
            if let Some(decoded) = decoded {
                input.next();
                output.push(decoded);
                continue;
            }
        }
        output.push(character);
    }
    output
}

fn open_private(path: &Path, unique: bool) -> io::Result<fs::File> {
    let mut options = OpenOptions::new();
    options.write(true).read(true);
    if unique {
        options.create_new(true);
    } else {
        options.create(true).truncate(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn save(path: &Path, temporary: &Path, data: &Layer) -> Result<(), SecretError> {
    let mut file = open_private(temporary, true).map_err(|_| HttpError::Unavailable)?;
    save_lines(&mut file, data)
        .and_then(|()| file.sync_all())
        .map_err(|_| HttpError::Unavailable)?;
    drop(file);
    fs::rename(temporary, path).map_err(|_| HttpError::Unavailable.into())
}

fn save_lines(file: &mut fs::File, data: &Layer) -> io::Result<()> {
    if data.is_empty() {
        return file.write_all(b"\n");
    }
    for (key, value) in data {
        let text = value.expose();
        if text.chars().any(|character| {
            character.is_whitespace() || matches!(character, '\'' | '"' | '#' | '\\')
        }) {
            write!(file, "{key}=\"")?;
            for character in text.chars() {
                match character {
                    '\\' => file.write_all(b"\\\\")?,
                    '\n' => file.write_all(b"\\n")?,
                    '\r' => file.write_all(b"\\r")?,
                    '\t' => file.write_all(b"\\t")?,
                    '"' => file.write_all(b"\\\"")?,
                    other => write!(file, "{other}")?,
                }
            }
            writeln!(file, "\"")?;
        } else {
            writeln!(file, "{key}={text}")?;
        }
    }
    Ok(())
}
