use std::{
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

use flate2::read::GzDecoder;
use http::Method;
use molecule_api::http::HttpError;
use molecule_api_http::{
    ServiceClient, accepted, ai_transport::secure_endpoint, body_with_limit, send,
};
use tempfile::{NamedTempFile, TempDir};
use tokio::{io::AsyncReadExt, sync::Mutex};
use url::Url;

const MAX_MODEL_BYTES: usize = 64 * 1024 * 1024;

pub struct TrainedDataOptions {
    pub lang_path: Url,
    pub cache_path: Option<PathBuf>,
    pub gzip: bool,
}

impl TrainedDataOptions {
    pub fn new(lang_path: Url) -> Self {
        Self {
            lang_path,
            cache_path: None,
            gzip: true,
        }
    }
}

enum Cache {
    Persistent(PathBuf),
    Application(TempDir),
}

impl Cache {
    fn path(&self) -> &Path {
        match self {
            Self::Persistent(path) => path,
            Self::Application(directory) => directory.path(),
        }
    }
}

enum Source {
    Directory(PathBuf),
    Mirror(Box<ServiceClient>),
}

impl Source {
    fn open(address: &Url, timeout: Duration) -> Result<Self, HttpError> {
        if address.scheme() == "file" {
            if address.query().is_some() || address.fragment().is_some() {
                return Err(HttpError::InvalidConfiguration);
            }
            return address
                .to_file_path()
                .map(Self::Directory)
                .map_err(|_| HttpError::InvalidConfiguration);
        }
        if !secure_endpoint(address) {
            return Err(HttpError::InvalidConfiguration);
        }
        ServiceClient::new(address.as_str(), None, timeout)
            .map(|client| Self::Mirror(Box::new(client)))
    }

    async fn read(&self, name: &str) -> Result<Vec<u8>, HttpError> {
        match self {
            Self::Mirror(http) => {
                let response = send(http.request(Method::GET, &[name])?).await?;
                body_with_limit(accepted(response)?, MAX_MODEL_BYTES).await
            }
            Self::Directory(directory) => {
                let path = directory.join(name);
                let metadata = tokio::fs::symlink_metadata(&path)
                    .await
                    .map_err(|_| HttpError::InvalidConfiguration)?;
                if !usable(&metadata) {
                    return Err(HttpError::InvalidConfiguration);
                }
                let model = tokio::fs::File::open(&path)
                    .await
                    .map_err(|_| HttpError::InvalidConfiguration)?;
                let mut bytes = Vec::new();
                model
                    .take(MAX_MODEL_BYTES as u64 + 1)
                    .read_to_end(&mut bytes)
                    .await
                    .map_err(|_| HttpError::Unavailable)?;
                if bytes.len() > MAX_MODEL_BYTES {
                    return Err(HttpError::InvalidResponse);
                }
                Ok(bytes)
            }
        }
    }
}

pub(crate) struct ModelCache {
    source: Source,
    cache: Cache,
    gzip: bool,
    load: Mutex<()>,
}

impl ModelCache {
    pub(crate) fn new(options: TrainedDataOptions, timeout: Duration) -> Result<Self, HttpError> {
        let source = Source::open(&options.lang_path, timeout)?;
        let cache = match options.cache_path {
            Some(path) => {
                std::fs::create_dir_all(&path).map_err(|_| HttpError::InvalidConfiguration)?;
                Cache::Persistent(
                    path.canonicalize()
                        .map_err(|_| HttpError::InvalidConfiguration)?,
                )
            }
            None => Cache::Application(
                tempfile::Builder::new()
                    .prefix("molecule-tessdata-")
                    .tempdir()
                    .map_err(|_| HttpError::InvalidConfiguration)?,
            ),
        };
        Ok(Self {
            source,
            cache,
            gzip: options.gzip,
            load: Mutex::new(()),
        })
    }

    /// Prepare each language validated by the OCR provider before starting Tesseract.
    pub(crate) async fn prepare(&self, languages: &str) -> Result<&Path, HttpError> {
        let directory = self.cache.path();
        let _load = self.load.lock().await;
        for language in languages.split('+') {
            let filename = format!("{language}.traineddata");
            let target = directory.join(&filename);
            match tokio::fs::symlink_metadata(&target).await {
                Ok(metadata) if usable(&metadata) => continue,
                Ok(_) => return Err(HttpError::InvalidConfiguration),
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(_) => return Err(HttpError::Unavailable),
            }
            let source_name = if self.gzip {
                format!("{filename}.gz")
            } else {
                filename
            };
            let bytes = self.source.read(&source_name).await?;
            let gzip = self.gzip;
            let directory = directory.to_owned();
            tokio::task::spawn_blocking(move || store(&directory, &target, gzip, bytes))
                .await
                .map_err(|_| HttpError::Unavailable)??;
        }
        Ok(directory)
    }
}

fn usable(metadata: &std::fs::Metadata) -> bool {
    metadata.is_file() && (1..=MAX_MODEL_BYTES as u64).contains(&metadata.len())
}

fn store(directory: &Path, target: &Path, gzip: bool, bytes: Vec<u8>) -> Result<(), HttpError> {
    let mut temporary = NamedTempFile::new_in(directory).map_err(|_| HttpError::Unavailable)?;
    if gzip {
        let mut compressed = GzDecoder::new(bytes.as_slice()).take(MAX_MODEL_BYTES as u64 + 1);
        let mut buffer = [0; 8192];
        let mut length = 0;
        loop {
            let read = compressed
                .read(&mut buffer)
                .map_err(|_| HttpError::InvalidResponse)?;
            if read == 0 {
                break;
            }
            length += read;
            if length > MAX_MODEL_BYTES {
                return Err(HttpError::InvalidResponse);
            }
            temporary
                .write_all(&buffer[..read])
                .map_err(|_| HttpError::Unavailable)?;
        }
        if length == 0 {
            return Err(HttpError::InvalidResponse);
        }
    } else {
        if bytes.is_empty() {
            return Err(HttpError::InvalidResponse);
        }
        temporary
            .write_all(&bytes)
            .map_err(|_| HttpError::Unavailable)?;
    }
    match temporary.persist_noclobber(target) {
        Ok(_) => Ok(()),
        Err(error) if error.error.kind() == ErrorKind::AlreadyExists => {
            std::fs::symlink_metadata(target)
                .ok()
                .filter(usable)
                .map(|_| ())
                .ok_or(HttpError::InvalidConfiguration)
        }
        Err(_) => Err(HttpError::Unavailable),
    }
}
