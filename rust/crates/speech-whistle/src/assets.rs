//! Remote HTTP/HTTPS asset download, atomic disk caching, sibling `needle.wasm`
//! derivation, and progress reporting for Whistle.

use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{BufWriter, ErrorKind, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, Mutex as StdMutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use reqwest::Client;
use tokio::sync::Mutex as AsyncMutex;
use url::Url;

use crate::{
    DEFAULT_WHISTLE_ENGINE_URL, DEFAULT_WHISTLE_WEIGHTS_URL, WhistleEngineError,
    WhistleEngineErrorCode,
};

/// Default timeout for Whistle engine and weights downloads (120 seconds),
/// matching TS `downloadTimeoutMs = 120_000`.
pub const DEFAULT_WHISTLE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);

/// Maximum size accepted for a single downloaded Whistle asset (128 MiB).
pub const MAX_WHISTLE_ASSET_BYTES: u64 = 128 * 1024 * 1024;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
static PATH_LOCKS: LazyLock<StdMutex<HashMap<PathBuf, Arc<AsyncMutex<()>>>>> =
    LazyLock::new(|| StdMutex::new(HashMap::new()));

/// Lifecycle stage emitted while Whistle assets download and initialize,
/// matching TS `ModelProgressEvent['status']`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ModelProgressStatus {
    Downloading,
    Loading,
    Ready,
    Error,
}

impl ModelProgressStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Downloading => "downloading",
            Self::Loading => "loading",
            Self::Ready => "ready",
            Self::Error => "error",
        }
    }
}

/// Progress event emitted while the Whistle engine and weights download/initialize,
/// matching TS `ModelProgressEvent` plus byte counters.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModelProgressEvent {
    pub status: ModelProgressStatus,
    /// Download percentage `0..=100` when `total_bytes` is known.
    pub progress: Option<u8>,
    /// Logical asset filename (`"needle.js"`, `"needle.wasm"`, `"whistle.cact"`), when known.
    pub file: Option<String>,
    /// Bytes downloaded so far for the current asset transfer, when downloading.
    pub downloaded_bytes: Option<u64>,
    /// Total expected bytes from `Content-Length`, when known.
    pub total_bytes: Option<u64>,
}

/// Optional progress callback receiving `(downloaded_bytes, total_bytes)`.
pub type DownloadProgressCallback = Arc<dyn Fn(u64, Option<u64>) + Send + Sync>;

/// Optional structured lifecycle progress callback receiving [`ModelProgressEvent`].
pub type ModelProgressCallback = Arc<dyn Fn(ModelProgressEvent) + Send + Sync>;

/// Resolved local paths to the Whistle engine glue, WASM binary, and weights.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WhistleAssets {
    pub glue: PathBuf,
    pub wasm: PathBuf,
    pub weights: PathBuf,
}

impl WhistleAssets {
    /// Returns whether all three resolved asset paths currently exist as non-empty regular files.
    pub fn all_exist(&self) -> bool {
        [&self.glue, &self.wasm, &self.weights]
            .into_iter()
            .all(|path| {
                fs::metadata(path)
                    .map(|meta| meta.is_file() && meta.len() > 0)
                    .unwrap_or(false)
            })
    }
}

/// Where each Whistle engine file comes from: a URL (fetched) or a local path (read),
/// matching TS `WhistleEngineSource`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WhistleEngineSource {
    pub js_url: String,
    pub wasm_url: String,
    pub weights_url: String,
    pub engine_path: Option<PathBuf>,
    pub wasm_path: Option<PathBuf>,
    pub weights_path: Option<PathBuf>,
}

/// Options for locating or downloading Whistle assets (`needle.js`, sibling
/// `needle.wasm`, and `whistle.cact`) into a local cache directory.
#[derive(Clone, Debug)]
pub struct WhistleAssetOptions {
    /// Directory where downloaded assets are cached on disk.
    pub cache_dir: PathBuf,
    /// URL of `needle.js`. Falls back to `WHISTLE_ENGINE_URL`, then [`DEFAULT_WHISTLE_ENGINE_URL`].
    pub engine_url: Option<String>,
    /// Optional explicit URL of `needle.wasm`. Defaults to sibling `needle.wasm` next to `engine_url`.
    pub wasm_url: Option<String>,
    /// URL of `whistle.cact`. Falls back to `WHISTLE_WEIGHTS_URL`, then [`DEFAULT_WHISTLE_WEIGHTS_URL`].
    pub weights_url: Option<String>,
    /// Local path to `needle.js` (must be paired with `wasm_path`). Wins over `engine_url`.
    pub engine_path: Option<PathBuf>,
    /// Local path to `needle.wasm` (must be paired with `engine_path`). Wins over `wasm_url`.
    pub wasm_path: Option<PathBuf>,
    /// Local path to `whistle.cact`. Wins over `weights_url`.
    pub weights_path: Option<PathBuf>,
    /// Per-file HTTP download timeout. Defaults to [`DEFAULT_WHISTLE_DOWNLOAD_TIMEOUT`].
    pub download_timeout: Duration,
    /// Whether unset fields read `WHISTLE_ENGINE_URL`, `WHISTLE_WEIGHTS_URL`,
    /// `NEEDLE_ENGINE_PATH`, `NEEDLE_WASM_PATH`, and `NEEDLE_WHISTLE_WEIGHTS`.
    pub read_env: bool,
}

impl WhistleAssetOptions {
    /// Create asset options targeting `cache_dir` with env-var fallback enabled.
    pub fn new(cache_dir: impl Into<PathBuf>) -> Self {
        Self {
            cache_dir: cache_dir.into(),
            engine_url: None,
            wasm_url: None,
            weights_url: None,
            engine_path: None,
            wasm_path: None,
            weights_path: None,
            download_timeout: DEFAULT_WHISTLE_DOWNLOAD_TIMEOUT,
            read_env: true,
        }
    }

    /// Populate asset options from an environment lookup function without mutating
    /// process environment variables.
    pub fn from_env_with(
        cache_dir: impl Into<PathBuf>,
        env: impl Fn(&str) -> Option<String>,
    ) -> Self {
        let get = |key: &str| env(key).filter(|value| !value.is_empty());
        Self {
            cache_dir: cache_dir.into(),
            engine_url: get("WHISTLE_ENGINE_URL"),
            wasm_url: None,
            weights_url: get("WHISTLE_WEIGHTS_URL"),
            engine_path: get("NEEDLE_ENGINE_PATH").map(PathBuf::from),
            wasm_path: get("NEEDLE_WASM_PATH").map(PathBuf::from),
            weights_path: get("NEEDLE_WHISTLE_WEIGHTS").map(PathBuf::from),
            download_timeout: DEFAULT_WHISTLE_DOWNLOAD_TIMEOUT,
            read_env: false,
        }
    }

    /// Resolve URLs and local overrides using the current process environment when `read_env` is true.
    pub fn resolve_source(&self) -> Result<WhistleEngineSource, WhistleEngineError> {
        self.resolve_source_with_env(|key| std::env::var(key).ok())
    }

    /// Resolve URLs and local overrides using a custom environment lookup function.
    pub fn resolve_source_with_env(
        &self,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<WhistleEngineSource, WhistleEngineError> {
        let read_env_var = |key: &str| {
            self.read_env
                .then(|| env(key).filter(|value| !value.is_empty()))
                .flatten()
        };

        let explicit_engine_urls = self.engine_url.is_some() || self.wasm_url.is_some();
        let (engine_path, wasm_path) = match (&self.engine_path, &self.wasm_path) {
            (Some(engine), Some(wasm)) => (Some(engine.clone()), Some(wasm.clone())),
            (Some(engine), None) => {
                let env_wasm = read_env_var("NEEDLE_WASM_PATH").map(PathBuf::from);
                if env_wasm.is_none() {
                    return Err(WhistleEngineError::new(
                        WhistleEngineErrorCode::DownloadFailed,
                        "engine_path and wasm_path must be set together (local needle.js and needle.wasm)",
                    ));
                }
                (Some(engine.clone()), env_wasm)
            }
            (None, Some(wasm)) => {
                let env_engine = read_env_var("NEEDLE_ENGINE_PATH").map(PathBuf::from);
                if env_engine.is_none() {
                    return Err(WhistleEngineError::new(
                        WhistleEngineErrorCode::DownloadFailed,
                        "engine_path and wasm_path must be set together (local needle.js and needle.wasm)",
                    ));
                }
                (env_engine, Some(wasm.clone()))
            }
            (None, None) if !explicit_engine_urls => {
                let env_engine = read_env_var("NEEDLE_ENGINE_PATH").map(PathBuf::from);
                let env_wasm = read_env_var("NEEDLE_WASM_PATH").map(PathBuf::from);
                if env_engine.is_some() != env_wasm.is_some() {
                    return Err(WhistleEngineError::new(
                        WhistleEngineErrorCode::DownloadFailed,
                        "engine_path and wasm_path must be set together (local needle.js and needle.wasm)",
                    ));
                }
                (env_engine, env_wasm)
            }
            (None, None) => (None, None),
        };

        let js_url = self
            .engine_url
            .as_deref()
            .filter(|url| !url.is_empty())
            .map(str::to_owned)
            .or_else(|| read_env_var("WHISTLE_ENGINE_URL"))
            .unwrap_or_else(|| DEFAULT_WHISTLE_ENGINE_URL.to_owned());

        let wasm_url = match self.wasm_url.as_deref().filter(|url| !url.is_empty()) {
            Some(explicit) => validate_http_url(explicit, "needle.wasm")?.to_string(),
            None => {
                if engine_path.is_some() && wasm_path.is_some() {
                    derive_wasm_url(&js_url).unwrap_or_else(|_| {
                        derive_wasm_url(DEFAULT_WHISTLE_ENGINE_URL)
                            .expect("default Whistle engine URL is valid")
                    })
                } else {
                    derive_wasm_url(&js_url)?
                }
            }
        };
        if engine_path.is_none() {
            validate_http_url(&js_url, "needle.js")?;
        }

        let weights_path = match &self.weights_path {
            Some(path) => Some(path.clone()),
            None if self.weights_url.is_some() => None,
            None => read_env_var("NEEDLE_WHISTLE_WEIGHTS").map(PathBuf::from),
        };

        let weights_url = self
            .weights_url
            .as_deref()
            .filter(|url| !url.is_empty())
            .map(str::to_owned)
            .or_else(|| read_env_var("WHISTLE_WEIGHTS_URL"))
            .unwrap_or_else(|| DEFAULT_WHISTLE_WEIGHTS_URL.to_owned());
        if weights_path.is_none() {
            validate_http_url(&weights_url, "whistle.cact")?;
        }

        Ok(WhistleEngineSource {
            js_url,
            wasm_url,
            weights_url,
            engine_path,
            wasm_path,
            weights_path,
        })
    }

    /// Compute the deterministic target paths for the resolved source without performing I/O.
    pub(crate) fn planned_paths(
        &self,
        source: &WhistleEngineSource,
    ) -> Result<WhistleAssets, WhistleEngineError> {
        let cache_dir = absolutize_path(&self.cache_dir)?;
        let glue = match &source.engine_path {
            Some(path) => absolutize_path(path)?,
            None => cached_asset_path(&cache_dir, &source.js_url, "needle.js"),
        };
        let wasm = match &source.wasm_path {
            Some(path) => absolutize_path(path)?,
            None => cached_asset_path(&cache_dir, &source.wasm_url, "needle.wasm"),
        };
        let weights = match &source.weights_path {
            Some(path) => absolutize_path(path)?,
            None => cached_asset_path(&cache_dir, &source.weights_url, "whistle.cact"),
        };
        Ok(WhistleAssets {
            glue,
            wasm,
            weights,
        })
    }
}

/// Derive the sibling `needle.wasm` URL from a `needle.js` HTTP/HTTPS URL,
/// matching TS `new URL('needle.wasm', jsUrl).href`.
pub fn derive_wasm_url(engine_url: &str) -> Result<String, WhistleEngineError> {
    let base = validate_http_url(engine_url, "needle.js")?;
    let sibling = base.join("needle.wasm").map_err(|err| {
        WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!("could not derive sibling needle.wasm URL from {engine_url}: {err}"),
        )
    })?;
    Ok(sibling.to_string())
}

pub(crate) struct ProgressSinks<'a> {
    pub on_progress: Option<&'a mut (dyn FnMut(u64, Option<u64>) + Send)>,
    pub on_event: Option<&'a mut (dyn FnMut(ModelProgressEvent) + Send)>,
    pub shared_progress: Option<&'a (dyn Fn(u64, Option<u64>) + Send + Sync)>,
    pub shared_event: Option<&'a (dyn Fn(ModelProgressEvent) + Send + Sync)>,
}

impl ProgressSinks<'_> {
    fn emit_bytes(&mut self, file: &str, downloaded: u64, total_bytes: Option<u64>) {
        if let Some(callback) = self.on_progress.as_deref_mut() {
            callback(downloaded, total_bytes);
        }
        if let Some(callback) = self.shared_progress {
            callback(downloaded, total_bytes);
        }
        let progress = total_bytes.and_then(|total| {
            if total == 0 {
                None
            } else {
                let pct = ((downloaded as f64 / total as f64) * 100.0).round();
                Some(pct.clamp(0.0, 100.0) as u8)
            }
        });
        self.emit_event(ModelProgressEvent {
            status: ModelProgressStatus::Downloading,
            progress,
            file: Some(file.to_owned()),
            downloaded_bytes: Some(downloaded),
            total_bytes,
        });
    }

    fn emit_event(&mut self, event: ModelProgressEvent) {
        if let Some(callback) = self.on_event.as_deref_mut() {
            callback(event.clone());
        }
        if let Some(callback) = self.shared_event {
            callback(event);
        }
    }
}

/// Ensure `needle.js`, sibling `needle.wasm`, and `whistle.cact` exist locally,
/// downloading missing remote HTTP/HTTPS assets into `options.cache_dir` via
/// atomic temp-file write + rename.
///
/// Reuses already-cached files without network requests. When `on_progress` is
/// supplied, invokes it with `(downloaded_bytes, total_bytes)` as chunks arrive
/// during remote downloads.
pub async fn ensure_whistle_assets(
    options: &WhistleAssetOptions,
    on_progress: Option<&mut (dyn FnMut(u64, Option<u64>) + Send)>,
) -> Result<WhistleAssets, WhistleEngineError> {
    ensure_whistle_assets_internal(
        options,
        ProgressSinks {
            on_progress,
            on_event: None,
            shared_progress: None,
            shared_event: None,
        },
    )
    .await
}

/// Same as [`ensure_whistle_assets`], emitting structured [`ModelProgressEvent`]
/// updates (`Loading`, `Downloading`, `Ready`, `Error`) matching TS `loadWhistleEngine`.
pub async fn ensure_whistle_assets_with_events(
    options: &WhistleAssetOptions,
    on_event: Option<&mut (dyn FnMut(ModelProgressEvent) + Send)>,
) -> Result<WhistleAssets, WhistleEngineError> {
    ensure_whistle_assets_internal(
        options,
        ProgressSinks {
            on_progress: None,
            on_event,
            shared_progress: None,
            shared_event: None,
        },
    )
    .await
}

pub(crate) async fn ensure_whistle_assets_internal(
    options: &WhistleAssetOptions,
    mut sinks: ProgressSinks<'_>,
) -> Result<WhistleAssets, WhistleEngineError> {
    sinks.emit_event(ModelProgressEvent {
        status: ModelProgressStatus::Loading,
        progress: None,
        file: None,
        downloaded_bytes: None,
        total_bytes: None,
    });

    let outcome = ensure_whistle_assets_inner(options, &mut sinks).await;

    match outcome {
        Ok(assets) => {
            sinks.emit_event(ModelProgressEvent {
                status: ModelProgressStatus::Ready,
                progress: None,
                file: None,
                downloaded_bytes: None,
                total_bytes: None,
            });
            Ok(assets)
        }
        Err(err) => {
            sinks.emit_event(ModelProgressEvent {
                status: ModelProgressStatus::Error,
                progress: None,
                file: None,
                downloaded_bytes: None,
                total_bytes: None,
            });
            Err(err)
        }
    }
}

async fn ensure_whistle_assets_inner(
    options: &WhistleAssetOptions,
    sinks: &mut ProgressSinks<'_>,
) -> Result<WhistleAssets, WhistleEngineError> {
    if options.download_timeout.is_zero() {
        return Err(WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            "Whistle download timeout must be greater than zero",
        ));
    }

    let source = options.resolve_source()?;
    let cache_dir = absolutize_path(&options.cache_dir)?;

    let mut client: Option<Client> = None;

    let glue = ensure_one_asset(
        source.engine_path.as_deref(),
        &source.js_url,
        "needle.js",
        &cache_dir,
        options.download_timeout,
        &mut client,
        sinks,
    )
    .await?;

    let wasm = ensure_one_asset(
        source.wasm_path.as_deref(),
        &source.wasm_url,
        "needle.wasm",
        &cache_dir,
        options.download_timeout,
        &mut client,
        sinks,
    )
    .await?;

    let weights = ensure_one_asset(
        source.weights_path.as_deref(),
        &source.weights_url,
        "whistle.cact",
        &cache_dir,
        options.download_timeout,
        &mut client,
        sinks,
    )
    .await?;

    Ok(WhistleAssets {
        glue,
        wasm,
        weights,
    })
}

async fn ensure_one_asset(
    local_path: Option<&Path>,
    url: &str,
    file: &str,
    cache_dir: &Path,
    timeout: Duration,
    client_slot: &mut Option<Client>,
    sinks: &mut ProgressSinks<'_>,
) -> Result<PathBuf, WhistleEngineError> {
    if let Some(local) = local_path {
        let absolute = absolutize_path(local)?;
        let metadata = fs::metadata(&absolute).map_err(|err| {
            WhistleEngineError::new(
                WhistleEngineErrorCode::DownloadFailed,
                format!(
                    "Whistle engine file {file} could not be read from {}: {err}",
                    absolute.display()
                ),
            )
        })?;
        if !metadata.is_file() || metadata.len() == 0 {
            return Err(WhistleEngineError::new(
                WhistleEngineErrorCode::DownloadFailed,
                format!(
                    "Whistle engine file {file} at {} is not a non-empty regular file",
                    absolute.display()
                ),
            ));
        }
        return Ok(absolute);
    }

    let validated = validate_http_url(url, file)?;
    let dest = cached_asset_path(cache_dir, validated.as_str(), file);
    if check_cached(&dest, file)? {
        return Ok(dest);
    }

    let lock = path_lock(&dest);
    let _guard = lock.lock().await;
    if check_cached(&dest, file)? {
        return Ok(dest);
    }

    let client = match client_slot {
        Some(existing) => existing,
        None => {
            let built = Client::builder().timeout(timeout).build().map_err(|err| {
                WhistleEngineError::new(
                    WhistleEngineErrorCode::DownloadFailed,
                    format!("Whistle HTTP client initialization failed: {err}"),
                )
            })?;
            client_slot.insert(built)
        }
    };

    download_to_cache(client, &validated, file, &dest, sinks).await?;

    Ok(dest)
}

async fn download_to_cache(
    client: &Client,
    url: &Url,
    file: &str,
    dest: &Path,
    sinks: &mut ProgressSinks<'_>,
) -> Result<(), WhistleEngineError> {
    let mut response = client.get(url.as_str()).send().await.map_err(|err| {
        WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!("Whistle engine file {file} could not be fetched from {url}: {err}"),
        )
    })?;

    let status = response.status();
    if !status.is_success() {
        drop(response);
        return Err(WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!(
                "Whistle engine file {file} fetch failed: HTTP {} from {url}",
                status.as_u16()
            ),
        ));
    }

    let total_bytes = response.content_length();
    if let Some(total) = total_bytes
        && total > MAX_WHISTLE_ASSET_BYTES
    {
        drop(response);
        return Err(WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!(
                "Whistle engine file {file} from {url} exceeds maximum allowed size ({total} > {MAX_WHISTLE_ASSET_BYTES} bytes)"
            ),
        ));
    }

    let parent = dest.parent().ok_or_else(|| {
        WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!(
                "Whistle cache destination {} has no parent directory",
                dest.display()
            ),
        )
    })?;
    fs::create_dir_all(parent).map_err(|err| {
        WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!(
                "Whistle cache directory {} could not be created: {err}",
                parent.display()
            ),
        )
    })?;

    let (temp_file, temp_path) = create_temp_file(parent, file)?;
    let mut temp_guard = TempFileGuard::new(temp_path.clone());
    let mut writer = BufWriter::new(temp_file);
    let mut downloaded: u64 = 0;

    while let Some(chunk) = response.chunk().await.map_err(|err| {
        WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!("Whistle engine file {file} download failed mid-stream from {url}: {err}"),
        )
    })? {
        if chunk.is_empty() {
            continue;
        }
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > MAX_WHISTLE_ASSET_BYTES {
            return Err(WhistleEngineError::new(
                WhistleEngineErrorCode::DownloadFailed,
                format!(
                    "Whistle engine file {file} from {url} exceeds maximum allowed size ({MAX_WHISTLE_ASSET_BYTES} bytes)"
                ),
            ));
        }
        writer.write_all(&chunk).map_err(|err| {
            WhistleEngineError::new(
                WhistleEngineErrorCode::DownloadFailed,
                format!("Whistle engine file {file} could not be written to cache: {err}"),
            )
        })?;
        sinks.emit_bytes(file, downloaded, total_bytes);
    }

    if downloaded == 0 {
        return Err(WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!("Whistle engine file {file} from {url} was empty"),
        ));
    }
    if let Some(expected) = total_bytes
        && downloaded < expected
    {
        return Err(WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!(
                "Whistle engine file {file} download failed mid-stream from {url}: received {downloaded} of {expected} bytes"
            ),
        ));
    }

    writer.flush().map_err(|err| {
        WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!("Whistle engine file {file} could not be flushed to cache: {err}"),
        )
    })?;
    let file_handle = writer.into_inner().map_err(|err| {
        WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!("Whistle engine file {file} could not finalize buffered write: {err}"),
        )
    })?;
    file_handle.sync_all().map_err(|err| {
        WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!("Whistle engine file {file} could not be synced to cache: {err}"),
        )
    })?;
    drop(file_handle);

    fs::rename(&temp_path, dest).map_err(|err| {
        WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!(
                "Whistle engine file {file} could not be moved into cache at {}: {err}",
                dest.display()
            ),
        )
    })?;
    temp_guard.disarm();
    Ok(())
}

fn validate_http_url(raw: &str, file: &str) -> Result<Url, WhistleEngineError> {
    let parsed = Url::parse(raw).map_err(|err| {
        WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!("Whistle engine file {file} has invalid URL {raw:?}: {err}"),
        )
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!(
                "Whistle engine file {file} URL must use http or https scheme, got {:?}",
                parsed.scheme()
            ),
        ));
    }
    Ok(parsed)
}

fn absolutize_path(path: &Path) -> Result<PathBuf, WhistleEngineError> {
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .map_err(|err| {
                WhistleEngineError::new(
                    WhistleEngineErrorCode::DownloadFailed,
                    format!("could not resolve relative path {}: {err}", path.display()),
                )
            })
    }
}

fn cached_asset_path(cache_dir: &Path, url: &str, file: &str) -> PathBuf {
    let digest = sha256_hex(url.as_bytes());
    cache_dir.join(&digest[..16]).join(file)
}

fn check_cached(dest: &Path, file: &str) -> Result<bool, WhistleEngineError> {
    match fs::symlink_metadata(dest) {
        Ok(meta)
            if meta.file_type().is_file()
                && (1..=MAX_WHISTLE_ASSET_BYTES).contains(&meta.len()) =>
        {
            Ok(true)
        }
        Ok(meta) if meta.file_type().is_file() && meta.len() == 0 => Ok(false),
        Ok(_) => Err(WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!(
                "Whistle cache path for {file} at {} is not a regular file",
                dest.display()
            ),
        )),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
        Err(err) => Err(WhistleEngineError::new(
            WhistleEngineErrorCode::DownloadFailed,
            format!(
                "Whistle cache path for {file} at {} could not be inspected: {err}",
                dest.display()
            ),
        )),
    }
}

fn create_temp_file(parent: &Path, file: &str) -> Result<(fs::File, PathBuf), WhistleEngineError> {
    let pid = std::process::id();
    for _ in 0..32 {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let temp_path = parent.join(format!(".{file}.{pid}.{seq}.tmp"));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
        {
            Ok(handle) => return Ok((handle, temp_path)),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => {
                return Err(WhistleEngineError::new(
                    WhistleEngineErrorCode::DownloadFailed,
                    format!(
                        "Whistle temporary cache file {} could not be created: {err}",
                        temp_path.display()
                    ),
                ));
            }
        }
    }
    Err(WhistleEngineError::new(
        WhistleEngineErrorCode::DownloadFailed,
        format!(
            "Whistle temporary cache file could not be allocated in {}",
            parent.display()
        ),
    ))
}

fn path_lock(dest: &Path) -> Arc<AsyncMutex<()>> {
    let mut locks = PATH_LOCKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    locks
        .entry(dest.to_path_buf())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}

struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

/// Pure-Rust FIPS 180-4 SHA-256 hex digest for deterministic cache keys without extra crate deps.
fn sha256_hex(input: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(input.len() + 72);
    padded.extend_from_slice(input);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for block in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut hex = String::with_capacity(64);
    for word in h {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{word:08x}");
    }
    hex
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn derive_wasm_url_resolves_sibling_and_rejects_non_http() {
        assert_eq!(
            derive_wasm_url(DEFAULT_WHISTLE_ENGINE_URL).unwrap(),
            "https://huggingface.co/Cactus-Compute/needle3/resolve/main/wasm/needle.wasm"
        );
        assert_eq!(
            derive_wasm_url("http://127.0.0.1:8080/v1/assets/custom.js?rev=2").unwrap(),
            "http://127.0.0.1:8080/v1/assets/needle.wasm"
        );
        assert_eq!(
            derive_wasm_url("file:///tmp/needle.js").unwrap_err().code,
            WhistleEngineErrorCode::DownloadFailed
        );
        assert_eq!(
            derive_wasm_url("ftp://example.test/needle.js")
                .unwrap_err()
                .code,
            WhistleEngineErrorCode::DownloadFailed
        );
        assert_eq!(
            derive_wasm_url("not-a-url").unwrap_err().code,
            WhistleEngineErrorCode::DownloadFailed
        );
    }
}
