//! Whistle speech recognition using an explicitly installed Cactus WASM model.

mod realtime;
mod wav;

pub use realtime::{StreamOptions, TranscriptionEvent, TranscriptionStream};

use std::{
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
};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Semaphore,
    time::timeout,
};

const WINDOW_SAMPLES: usize = SAMPLE_RATE as usize * 30;
const MAX_OUTPUT: u64 = 8 * 1024 * 1024;
const MAX_KEYWORD_BYTES: usize = 16 * 1024;
const LANGUAGES: [&str; 7] = ["en", "de", "fr", "es", "it", "nl", "pl"];

/// Trusted local paths to the runtime, engine glue, and matching model files.
pub struct Config {
    pub node: PathBuf,
    pub glue: PathBuf,
    pub wasm: PathBuf,
    pub weights: PathBuf,
    pub language: Option<String>,
    pub keywords: Option<String>,
    pub deadline: Duration,
}

/// Transcription provider reading uncompressed WAV and emitting timed text.
#[derive(Clone)]
pub struct Whistle {
    config: Arc<Config>,
    engine: Arc<Semaphore>,
}

impl Whistle {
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
            engine: Arc::new(Semaphore::new(1)),
        })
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

    fn command(&self, mode: &str) -> Command {
        let args: [&std::ffi::OsStr; 3] =
            [&self.config.glue, &self.config.wasm, &self.config.weights]
                .map(|path| path.as_os_str());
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

    async fn run(&self, samples: Vec<f32>, header: Options<'_>) -> Result<Vec<Window>, HttpError> {
        let header = serde_json::to_vec(&header).map_err(|_| HttpError::InvalidRequest)?;
        let mut command = self.command("batch");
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
        let events = Whistle::transcribe_stream(
            self,
            audio,
            StreamOptions {
                sample_rate: params.sample_rate_hz().get(),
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
        let result = self
            .run(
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

fn language(value: Option<&str>) -> Result<Option<String>, HttpError> {
    let Some(value) = value.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let base = value
        .split('-')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !LANGUAGES.contains(&base.as_str()) {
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
