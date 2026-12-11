//! Whistle speech recognition using Cactus WASM engine assets (trusted local
//! paths or automatically downloaded and cached over HTTP/HTTPS).

mod assets;
mod realtime;
mod wav;

pub use assets::{
    DEFAULT_WHISTLE_DOWNLOAD_TIMEOUT, DownloadProgressCallback, MAX_WHISTLE_ASSET_BYTES,
    ModelProgressCallback, ModelProgressEvent, ModelProgressStatus, WhistleAssetOptions,
    WhistleAssets, WhistleEngineSource, derive_wasm_url, ensure_whistle_assets,
    ensure_whistle_assets_with_events,
};
pub use realtime::{StreamOptions, TranscriptionEvent, TranscriptionStream};
pub use wav::{
    DecodedWav, FloatBlockResampler, MAX_SOURCE_SAMPLE_RATE, MIN_SOURCE_SAMPLE_RATE,
    WHISTLE_SAMPLE_RATE, WhistleWavError, WhistleWavErrorCode, decode_wav_to_mono_16k,
    resample_linear,
};

use std::{
    fmt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::{
    ai_speech::{
        AudioStream, SpeechParams, SpeechProvider, SpeechResult, TimestampGranularity,
        TranscribeParams, TranscribeStreamParams, Transcription, TranscriptionSegment,
        TranscriptionStream as CoreTranscriptionStream, TranscriptionStreamEvent,
        TranscriptionWord, Voice, map_transcription_stream, pcm::SAMPLE_RATE,
    },
    http::HttpError,
    secrets::{Definition, Definitions},
};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::{Mutex, Semaphore},
    time::timeout,
};

/// Default URL of the Cactus `needle.js` WASM glue (Hugging Face mirror).
pub const DEFAULT_WHISTLE_ENGINE_URL: &str =
    "https://huggingface.co/Cactus-Compute/needle3/resolve/main/wasm/needle.js";
/// Default URL of the `whistle.cact` weights (16.9 MB, Hugging Face).
pub const DEFAULT_WHISTLE_WEIGHTS_URL: &str =
    "https://huggingface.co/Cactus-Compute/whistle/resolve/main/whistle.cact";
/// Longest clip one `needle_transcribe` pass accepts in seconds.
pub const WHISTLE_MAX_CLIP_SECONDS: usize = 30;
/// Whistle's full language list as ISO 639-1 codes.
pub const WHISTLE_LANGUAGES: [&str; 7] = ["en", "de", "fr", "es", "it", "nl", "pl"];

const WINDOW_SAMPLES: usize = SAMPLE_RATE as usize * WHISTLE_MAX_CLIP_SECONDS;
const MAX_OUTPUT: u64 = 8 * 1024 * 1024;
const MAX_KEYWORD_BYTES: usize = 16 * 1024;

/// Stage classification for [`WhistleEngineError`], matching TS `@molecule/api-ai-speech-whistle`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WhistleEngineErrorCode {
    DownloadFailed,
    LoadFailed,
    TranscribeFailed,
    StreamFailed,
}

impl WhistleEngineErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DownloadFailed => "download-failed",
            Self::LoadFailed => "load-failed",
            Self::TranscribeFailed => "transcribe-failed",
            Self::StreamFailed => "stream-failed",
        }
    }
}

/// Typed engine error matching TS `WhistleEngineError`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WhistleEngineError {
    pub code: WhistleEngineErrorCode,
    pub message: String,
}

impl WhistleEngineError {
    pub fn new(code: WhistleEngineErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for WhistleEngineError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for WhistleEngineError {}

impl From<WhistleEngineError> for HttpError {
    fn from(_: WhistleEngineError) -> Self {
        Self::Unavailable
    }
}

/// Normalize keyword biasing list into Whistle's newline-separated string format.
pub fn normalize_keywords(keywords: &[&str]) -> Option<String> {
    let joined = keywords.join("\n");
    (!joined.is_empty()).then_some(joined)
}

/// Resolve a BCP-47 or ISO 639-1 language tag against Whistle's 7 supported languages.
/// Returns `Ok(None)` when absent or empty (auto-detect), or `Err(HttpError::InvalidRequest)`
/// when the language is outside `WHISTLE_LANGUAGES`.
pub fn resolve_language(value: Option<&str>) -> Result<Option<String>, HttpError> {
    language(value)
}

/// Create a Whistle speech provider from trusted local runtime and model paths.
pub fn create_provider(config: Config) -> Result<Whistle, HttpError> {
    Whistle::new(config)
}

/// Create a Whistle speech provider with automatic HTTP/HTTPS asset download and
/// disk caching, mirroring TS `createProvider(WhistleSpeechConfig)`.
pub fn create_provider_with_config(config: WhistleSpeechConfig) -> Result<Whistle, HttpError> {
    Whistle::from_speech_config(config)
}

/// Trusted local paths to the runtime, engine glue, and matching model files.
#[derive(Clone, Debug)]
pub struct Config {
    pub node: PathBuf,
    pub glue: PathBuf,
    pub wasm: PathBuf,
    pub weights: PathBuf,
    pub language: Option<String>,
    pub keywords: Option<String>,
    pub deadline: Duration,
}

/// Configuration for creating a [`Whistle`] provider with automatic HTTP/HTTPS
/// asset download, disk caching, and optional local path overrides.
///
/// Mirrors TS `WhistleSpeechConfig` from `@molecule/api-ai-speech-whistle` while
/// adding explicit `node` runtime and `cache_dir` settings for Rust.
#[derive(Clone)]
pub struct WhistleSpeechConfig {
    /// Path to the `node` executable. When `None`, `node` is located via `PATH`.
    pub node: Option<PathBuf>,
    /// Directory where downloaded `needle.js`, `needle.wasm`, and `whistle.cact`
    /// are cached. Defaults to `<temp_dir>/molecule-whistle-cache`.
    pub cache_dir: Option<PathBuf>,
    /// URL of `needle.js`. Falls back to `WHISTLE_ENGINE_URL`, then [`DEFAULT_WHISTLE_ENGINE_URL`].
    pub engine_url: Option<String>,
    /// Optional explicit URL of `needle.wasm`. Defaults to sibling `needle.wasm` next to `engine_url`.
    pub wasm_url: Option<String>,
    /// URL of `whistle.cact`. Falls back to `WHISTLE_WEIGHTS_URL`, then [`DEFAULT_WHISTLE_WEIGHTS_URL`].
    pub weights_url: Option<String>,
    /// Local path to `needle.js` (requires `wasm_path`). Falls back to `NEEDLE_ENGINE_PATH`.
    pub engine_path: Option<PathBuf>,
    /// Local path to `needle.wasm` (requires `engine_path`). Falls back to `NEEDLE_WASM_PATH`.
    pub wasm_path: Option<PathBuf>,
    /// Local path to `whistle.cact` (wins over `weights_url`). Falls back to `NEEDLE_WHISTLE_WEIGHTS`.
    pub weights_path: Option<PathBuf>,
    /// Default ISO 639-1 or BCP-47 language forced for every transcription.
    pub default_language: Option<String>,
    /// Default newline-separated keywords for keyword biasing when a call omits `prompt`.
    pub default_keywords: Option<String>,
    /// Per-call worker execution deadline. Defaults to 120 seconds.
    pub deadline: Duration,
    /// Per-file HTTP download timeout. Defaults to [`DEFAULT_WHISTLE_DOWNLOAD_TIMEOUT`].
    pub download_timeout: Duration,
    /// Optional download progress callback receiving `(downloaded_bytes, total_bytes)`.
    pub on_progress: Option<DownloadProgressCallback>,
    /// Optional structured lifecycle progress callback matching TS `ModelProgressEvent`.
    pub on_event: Option<ModelProgressCallback>,
}

impl Default for WhistleSpeechConfig {
    fn default() -> Self {
        Self {
            node: None,
            cache_dir: None,
            engine_url: None,
            wasm_url: None,
            weights_url: None,
            engine_path: None,
            wasm_path: None,
            weights_path: None,
            default_language: None,
            default_keywords: None,
            deadline: Duration::from_secs(120),
            download_timeout: DEFAULT_WHISTLE_DOWNLOAD_TIMEOUT,
            on_progress: None,
            on_event: None,
        }
    }
}

impl fmt::Debug for WhistleSpeechConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WhistleSpeechConfig")
            .field("node", &self.node)
            .field("cache_dir", &self.cache_dir)
            .field("engine_url", &self.engine_url)
            .field("wasm_url", &self.wasm_url)
            .field("weights_url", &self.weights_url)
            .field("engine_path", &self.engine_path)
            .field("wasm_path", &self.wasm_path)
            .field("weights_path", &self.weights_path)
            .field("default_language", &self.default_language)
            .field("default_keywords", &self.default_keywords)
            .field("deadline", &self.deadline)
            .field("download_timeout", &self.download_timeout)
            .field("on_progress", &self.on_progress.is_some())
            .field("on_event", &self.on_event.is_some())
            .finish()
    }
}

struct AutoDownloadConfig {
    options: WhistleAssetOptions,
    on_progress: Option<DownloadProgressCallback>,
    on_event: Option<ModelProgressCallback>,
}

/// Transcription provider reading uncompressed WAV and emitting timed text.
#[derive(Clone)]
pub struct Whistle {
    config: Arc<Config>,
    auto_download: Option<Arc<AutoDownloadConfig>>,
    resolved_assets: Arc<Mutex<Option<WhistleAssets>>>,
    engine: Arc<Semaphore>,
}

impl Whistle {
    /// Return the 5 optional configuration secret definitions for Whistle.
    pub fn secret_definitions() -> Vec<Definition> {
        vec![
            Definition {
                key: "WHISTLE_ENGINE_URL".into(),
                description: "Whistle engine URL — URL of the Cactus needle.js WASM glue; needle.wasm is resolved from the same directory. Defaults to the Hugging Face copy.".into(),
                required: false,
                help_url: Some("https://cactuscompute.com/blog/whistle".into()),
                pattern: None,
                example: Some(DEFAULT_WHISTLE_ENGINE_URL.into()),
                default: None,
            },
            Definition {
                key: "WHISTLE_WEIGHTS_URL".into(),
                description: "Whistle weights URL — URL of the 16.9 MB whistle.cact model file. Defaults to the Hugging Face copy.".into(),
                required: false,
                help_url: Some("https://huggingface.co/Cactus-Compute/whistle".into()),
                pattern: None,
                example: Some(DEFAULT_WHISTLE_WEIGHTS_URL.into()),
                default: None,
            },
            Definition {
                key: "NEEDLE_WHISTLE_WEIGHTS".into(),
                description: "Whistle weights path — local path to whistle.cact (the vendor Python layer uses the same variable). Wins over WHISTLE_WEIGHTS_URL.".into(),
                required: false,
                help_url: Some("https://cactuscompute.com/blog/needle-python-docs".into()),
                pattern: None,
                example: Some("/opt/models/whistle.cact".into()),
                default: None,
            },
            Definition {
                key: "NEEDLE_ENGINE_PATH".into(),
                description: "Whistle engine JS path — local path to needle.js; set together with NEEDLE_WASM_PATH to run fully offline.".into(),
                required: false,
                help_url: Some("https://cactuscompute.com/blog/needle-supported-devices".into()),
                pattern: None,
                example: Some("/opt/needle/wasm/needle.js".into()),
                default: None,
            },
            Definition {
                key: "NEEDLE_WASM_PATH".into(),
                description: "Whistle engine wasm path — local path to needle.wasm; set together with NEEDLE_ENGINE_PATH to run fully offline.".into(),
                required: false,
                help_url: Some("https://cactuscompute.com/blog/needle-supported-devices".into()),
                pattern: None,
                example: Some("/opt/needle/wasm/needle.wasm".into()),
                default: None,
            },
        ]
    }

    /// Register Whistle's optional configuration keys in a secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        definitions.register_many(Self::secret_definitions());
    }

    pub fn new(mut config: Config) -> Result<Self, HttpError> {
        if config.deadline.is_zero()
            || [&config.node, &config.glue, &config.wasm, &config.weights]
                .iter()
                .any(|path| !path.is_absolute() || !path.is_file())
        {
            return Err(HttpError::InvalidConfiguration);
        }
        config.language =
            language(config.language.as_deref()).map_err(|_| HttpError::InvalidConfiguration)?;
        keywords(config.keywords.as_deref()).map_err(|_| HttpError::InvalidConfiguration)?;
        Ok(Self {
            config: Arc::new(config),
            auto_download: None,
            resolved_assets: Arc::new(Mutex::new(None)),
            engine: Arc::new(Semaphore::new(1)),
        })
    }

    /// Create a Whistle provider that automatically downloads missing remote assets
    /// (`needle.js`, sibling `needle.wasm`, and `whistle.cact`) into `cache_dir` on
    /// first use, honoring local path overrides and env fallbacks.
    pub fn from_speech_config(config: WhistleSpeechConfig) -> Result<Self, HttpError> {
        Self::from_speech_config_with_env(config, |key| std::env::var(key).ok())
    }

    /// Create a Whistle provider with automatic asset download using a custom
    /// environment lookup function instead of reading process environment variables.
    pub fn from_speech_config_with_env(
        config: WhistleSpeechConfig,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, HttpError> {
        if config.deadline.is_zero() || config.download_timeout.is_zero() {
            return Err(HttpError::InvalidConfiguration);
        }
        let node = match config.node {
            Some(path) => path,
            None => find_node_in_path().ok_or(HttpError::InvalidConfiguration)?,
        };
        if !node.is_absolute() || !node.is_file() {
            return Err(HttpError::InvalidConfiguration);
        }
        let normalized_language = language(config.default_language.as_deref())
            .map_err(|_| HttpError::InvalidConfiguration)?;
        let normalized_keywords = keywords(config.default_keywords.as_deref())
            .map_err(|_| HttpError::InvalidConfiguration)?
            .map(str::to_owned);

        let cache_dir = config
            .cache_dir
            .unwrap_or_else(|| std::env::temp_dir().join("molecule-whistle-cache"));
        let raw_options = WhistleAssetOptions {
            cache_dir: cache_dir.clone(),
            engine_url: config.engine_url,
            wasm_url: config.wasm_url,
            weights_url: config.weights_url,
            engine_path: config.engine_path,
            wasm_path: config.wasm_path,
            weights_path: config.weights_path,
            download_timeout: config.download_timeout,
            read_env: true,
        };
        let source = raw_options
            .resolve_source_with_env(env)
            .map_err(|_| HttpError::InvalidConfiguration)?;
        let planned = raw_options
            .planned_paths(&source)
            .map_err(|_| HttpError::InvalidConfiguration)?;

        let pinned_options = WhistleAssetOptions {
            cache_dir,
            engine_url: Some(source.js_url),
            wasm_url: Some(source.wasm_url),
            weights_url: Some(source.weights_url),
            engine_path: source.engine_path,
            wasm_path: source.wasm_path,
            weights_path: source.weights_path,
            download_timeout: config.download_timeout,
            read_env: false,
        };

        Ok(Self {
            config: Arc::new(Config {
                node,
                glue: planned.glue,
                wasm: planned.wasm,
                weights: planned.weights,
                language: normalized_language,
                keywords: normalized_keywords,
                deadline: config.deadline,
            }),
            auto_download: Some(Arc::new(AutoDownloadConfig {
                options: pinned_options,
                on_progress: config.on_progress,
                on_event: config.on_event,
            })),
            resolved_assets: Arc::new(Mutex::new(None)),
            engine: Arc::new(Semaphore::new(1)),
        })
    }

    /// Create a Whistle provider backed by env configuration (`NEEDLE_*` / `WHISTLE_*`)
    /// that automatically downloads remote assets into `cache_dir` when local paths are unset.
    pub fn from_env_with_cache(
        node: impl AsRef<Path>,
        cache_dir: impl Into<PathBuf>,
    ) -> Result<Self, HttpError> {
        Self::from_speech_config(WhistleSpeechConfig {
            node: Some(node.as_ref().to_path_buf()),
            cache_dir: Some(cache_dir.into()),
            ..WhistleSpeechConfig::default()
        })
    }

    /// Ensure the engine glue, WASM binary, and weights files are present on disk.
    ///
    /// For trusted-local [`Whistle::new`] providers this returns the configured paths
    /// immediately. For auto-download providers created via [`Whistle::from_speech_config`]
    /// this downloads any missing assets into `cache_dir` (idempotently reusing cached
    /// files on subsequent calls) and retries cleanly after any failed download.
    pub async fn ensure_assets(&self) -> Result<WhistleAssets, WhistleEngineError> {
        let Some(auto) = &self.auto_download else {
            return Ok(WhistleAssets {
                glue: self.config.glue.clone(),
                wasm: self.config.wasm.clone(),
                weights: self.config.weights.clone(),
            });
        };
        let mut guard = self.resolved_assets.lock().await;
        if let Some(cached) = guard.as_ref()
            && cached.all_exist()
        {
            return Ok(cached.clone());
        }
        let assets = assets::ensure_whistle_assets_internal(
            &auto.options,
            assets::ProgressSinks {
                on_progress: None,
                on_event: None,
                shared_progress: auto.on_progress.as_deref(),
                shared_event: auto.on_event.as_deref(),
            },
        )
        .await?;
        *guard = Some(assets.clone());
        Ok(assets)
    }

    /// Inspect the immutable provider configuration.
    pub fn config(&self) -> &Config {
        &self.config
    }

    pub fn from_env(node: impl AsRef<Path>) -> Result<Self, HttpError> {
        fn path(name: &str) -> Result<PathBuf, HttpError> {
            std::env::var_os(name)
                .map(PathBuf::from)
                .ok_or(HttpError::InvalidConfiguration)
        }
        Self::new(Config {
            node: node.as_ref().into(),
            glue: path("NEEDLE_ENGINE_PATH")?,
            wasm: path("NEEDLE_WASM_PATH")?,
            weights: path("NEEDLE_WHISTLE_WEIGHTS")?,
            language: None,
            keywords: None,
            deadline: Duration::from_secs(120),
        })
    }

    fn command(&self, assets: &WhistleAssets, mode: &str) -> Command {
        let args: [&std::ffi::OsStr; 3] =
            [&assets.glue, &assets.wasm, &assets.weights].map(|path| path.as_os_str());
        let mut command = Command::new(&self.config.node);
        command
            .args([
                "--input-type=module",
                "--eval",
                include_str!("worker.mjs"),
                "--",
            ])
            .args(args)
            .arg(mode)
            .env_clear()
            .env("LANG", "C")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        command
    }

    async fn run(
        &self,
        assets: &WhistleAssets,
        samples: Vec<f32>,
        header: Options<'_>,
    ) -> Result<Vec<Window>, HttpError> {
        let header = serde_json::to_vec(&header).map_err(|_| HttpError::InvalidRequest)?;
        let mut command = self.command(assets, "batch");
        timeout(self.config.deadline, async {
            let _engine = self
                .engine
                .acquire()
                .await
                .map_err(|_| HttpError::Unavailable)?;
            let mut child = command.spawn().map_err(|_| HttpError::Unavailable)?;
            let mut input = child.stdin.take().ok_or(HttpError::Unavailable)?;
            let mut output = child
                .stdout
                .take()
                .ok_or(HttpError::Unavailable)?
                .take(MAX_OUTPUT + 1);
            let write = async move {
                input.write_all(&header).await?;
                input.write_all(b"\n").await?;
                for samples in samples.chunks(4096) {
                    let bytes: Vec<u8> = samples
                        .iter()
                        .flat_map(|sample| sample.to_le_bytes())
                        .collect();
                    input.write_all(&bytes).await?;
                }
                input.shutdown().await
            };
            let read = async {
                let mut bytes = Vec::new();
                output.read_to_end(&mut bytes).await?;
                Ok::<_, std::io::Error>(bytes)
            };
            let ((), result) = tokio::try_join!(write, read).map_err(|_| HttpError::Unavailable)?;
            if result.len() as u64 > MAX_OUTPUT {
                return Err(HttpError::InvalidResponse);
            }
            if !child
                .wait()
                .await
                .map_err(|_| HttpError::Unavailable)?
                .success()
            {
                return Err(HttpError::Unavailable);
            }
            serde_json::from_slice(&result).map_err(|_| HttpError::InvalidResponse)
        })
        .await
        .map_err(|_| HttpError::TimedOut)?
    }
}

#[derive(Serialize)]
struct Options<'a> {
    language: Option<&'a str>,
    keywords: Option<&'a str>,
    words: bool,
}

#[derive(Deserialize)]
struct Window {
    text: String,
    language: String,
    words: Option<Vec<TranscriptionWord>>,
}

#[async_trait]
impl SpeechProvider for Whistle {
    fn name(&self) -> &str {
        "whistle"
    }

    async fn synthesize(&self, _: &SpeechParams) -> Result<SpeechResult, HttpError> {
        Err(HttpError::InvalidRequest)
    }

    async fn stream(&self, _: &SpeechParams) -> Result<AudioStream, HttpError> {
        Err(HttpError::InvalidRequest)
    }

    async fn list_voices(&self) -> Result<Vec<Voice>, HttpError> {
        Err(HttpError::InvalidRequest)
    }

    fn streaming_append_only(&self) -> bool {
        true
    }

    async fn transcribe_stream(
        &self,
        audio: AudioStream,
        params: TranscribeStreamParams,
    ) -> Result<CoreTranscriptionStream, HttpError> {
        if params.diarize == Some(true) {
            return Err(HttpError::InvalidRequest);
        }
        let sample_rate = params.sample_rate_hz().get();
        let _ = molecule_api::ai_speech::pcm::Pcm::new(sample_rate)?;
        let _ = language(
            params
                .language
                .as_deref()
                .or(self.config.language.as_deref()),
        )?;
        let _ = keywords(params.prompt.as_deref().or(self.config.keywords.as_deref()))?;
        let _ = self.ensure_assets().await.map_err(HttpError::from)?;
        let events = Whistle::transcribe_stream(
            self,
            audio,
            StreamOptions {
                sample_rate,
                language: params.language,
                keywords: params.prompt,
            },
        )?;
        Ok(map_transcription_stream(
            events,
            params.cancellation,
            |event| match event {
                TranscriptionEvent::Delta { text } => TranscriptionStreamEvent::Delta { text },
                TranscriptionEvent::Partial { text } => TranscriptionStreamEvent::Partial { text },
                TranscriptionEvent::Final { text } => {
                    TranscriptionStreamEvent::Final { text, words: None }
                }
            },
        ))
    }

    async fn transcribe(&self, params: &TranscribeParams) -> Result<Transcription, HttpError> {
        let language = language(
            params
                .language
                .as_deref()
                .or(self.config.language.as_deref()),
        )?;
        let keywords = keywords(
            params
                .recording
                .prompt
                .as_deref()
                .or(self.config.keywords.as_deref()),
        )?;
        let words = matches!(
            params.timestamp_granularity,
            Some(TimestampGranularity::Word | TimestampGranularity::Both)
        );
        let samples = wav::samples(&params.recording.audio)?;
        let count = samples.len();
        let assets = self.ensure_assets().await.map_err(HttpError::from)?;
        let result = self
            .run(
                &assets,
                samples,
                Options {
                    language: language.as_deref(),
                    keywords,
                    words,
                },
            )
            .await?;
        combine(count, result)
    }
}

fn find_node_in_path() -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join("node"))
        .find(|path| path.is_absolute() && path.is_file())
}

fn language(value: Option<&str>) -> Result<Option<String>, HttpError> {
    let Some(value) = value.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let base = value
        .split('-')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !WHISTLE_LANGUAGES.contains(&base.as_str()) {
        return Err(HttpError::InvalidRequest);
    }
    Ok(Some(base))
}

fn keywords(value: Option<&str>) -> Result<Option<&str>, HttpError> {
    if value.is_some_and(|value| value.len() > MAX_KEYWORD_BYTES || value.contains('\0')) {
        return Err(HttpError::InvalidRequest);
    }
    Ok(value.filter(|value| !value.is_empty()))
}

fn combine(count: usize, windows: Vec<Window>) -> Result<Transcription, HttpError> {
    if count.div_ceil(WINDOW_SAMPLES) != windows.len() {
        return Err(HttpError::InvalidResponse);
    }
    let rate = f64::from(SAMPLE_RATE);
    let mut result = Transcription {
        duration: Some(count as f64 / rate),
        ..Transcription::default()
    };
    let mut segments = Vec::new();
    let mut words = Vec::new();
    for (index, window) in windows.into_iter().enumerate() {
        if !window.language.is_empty() && result.language.is_none() {
            result.language = Some(window.language);
        }
        let text = window.text.trim();
        if text.is_empty() {
            continue;
        }
        if !result.text.is_empty() {
            result.text.push(' ');
        }
        result.text.push_str(text);
        let start = (index * WINDOW_SAMPLES) as f64 / rate;
        let end = ((index + 1) * WINDOW_SAMPLES).min(count) as f64 / rate;
        segments.push(TranscriptionSegment {
            id: segments.len() as u32,
            start,
            end,
            text: text.to_owned(),
            speaker: None,
        });
        for mut word in window.words.into_iter().flatten() {
            if !word.start.is_finite() || !word.end.is_finite() || word.end < word.start {
                return Err(HttpError::InvalidResponse);
            }
            word.start += start;
            word.end += start;
            words.push(word);
        }
    }
    result.segments = (!segments.is_empty()).then_some(segments);
    result.words = (!words.is_empty()).then_some(words);
    Ok(result)
}
