//! Provider-neutral speech synthesis, transcription, and streamed audio.

pub mod pcm;

use std::collections::BTreeMap;
use std::fmt;
use std::num::NonZeroU32;
use std::pin::Pin;
use std::sync::Arc;

use async_trait::async_trait;
use futures_util::{Stream, StreamExt, stream};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};
use crate::http::HttpError;
use crate::secrets::SecretValue;

pub const SPEECH: Category<dyn SpeechProvider> = Category::new("ai-speech");

/// Access the speech provider registered by the current application.
pub struct SpeechClient<'a>(&'a Registry);

#[derive(Debug, Eq, PartialEq)]
pub struct MissingSpeechProvider(MissingBond);

impl fmt::Display for MissingSpeechProvider {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("AISpeech provider not configured. Bond a ai-speech provider first.")
    }
}

impl std::error::Error for MissingSpeechProvider {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

impl<'a> SpeechClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(SPEECH);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn SpeechProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(SPEECH, provider).map(|_| ())
    }

    pub fn provider(&self) -> Option<Arc<dyn SpeechProvider>> {
        self.0.get(SPEECH)
    }

    pub fn has_provider(&self) -> bool {
        self.provider().is_some()
    }

    pub fn require_provider(&self) -> Result<Arc<dyn SpeechProvider>, MissingSpeechProvider> {
        self.0.require(SPEECH).map_err(MissingSpeechProvider)
    }
}

/// Common settings shared by speech providers. Provider-specific settings remain on their bonds.
#[derive(Clone, Default)]
pub struct SpeechConfig {
    pub api_key: Option<SecretValue>,
    pub default_tts_model: Option<String>,
    pub default_stt_model: Option<String>,
    pub default_voice: Option<String>,
    pub default_voice_id: Option<String>,
    pub default_model: Option<String>,
    pub base_url: Option<String>,
}

/// A provider's voice and model identifiers and adjustable speech parameters.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechParams {
    pub text: String,
    pub voice_id: String,
    pub model: Option<String>,
    pub output_format: Option<String>,
    pub stability: Option<f64>,
    pub similarity_boost: Option<f64>,
    pub style: Option<f64>,
    pub use_speaker_boost: Option<bool>,
    pub speed: Option<f64>,
    pub language_code: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechResult {
    pub audio: Vec<u8>,
    pub content_type: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Voice {
    pub voice_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub labels: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub languages: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_url: Option<String>,
}

/// Standard media formats shared by speech synthesizers.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TtsAudioFormat {
    #[default]
    Mp3,
    Opus,
    Aac,
    Flac,
    Wav,
    Pcm,
}

/// Provider-specific presets for the more detailed synthesis options.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum VoiceAudioFormat {
    #[serde(rename = "mp3_44100_128")]
    Mp3At44100Hz128Kbps,
    #[serde(rename = "mp3_44100_192")]
    Mp3At44100Hz192Kbps,
    #[serde(rename = "mp3_22050_32")]
    Mp3At22050Hz32Kbps,
    #[serde(rename = "pcm_16000")]
    Pcm16000,
    #[serde(rename = "pcm_22050")]
    Pcm22050,
    #[serde(rename = "pcm_24000")]
    Pcm24000,
    #[serde(rename = "pcm_44100")]
    Pcm44100,
    #[serde(rename = "ulaw_8000")]
    Ulaw8000,
    #[serde(rename = "opus")]
    Opus,
    #[serde(rename = "aac")]
    Aac,
    #[serde(rename = "flac")]
    Flac,
}

impl TtsAudioFormat {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Mp3 => "mp3",
            Self::Opus => "opus",
            Self::Aac => "aac",
            Self::Flac => "flac",
            Self::Wav => "wav",
            Self::Pcm => "pcm",
        }
    }

    pub const fn content_type(self) -> &'static str {
        match self {
            Self::Mp3 => "audio/mpeg",
            Self::Opus => "audio/opus",
            Self::Aac => "audio/aac",
            Self::Flac => "audio/flac",
            Self::Wav => "audio/wav",
            Self::Pcm => "audio/pcm",
        }
    }
}

impl core::str::FromStr for TtsAudioFormat {
    type Err = HttpError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "mp3" => Ok(Self::Mp3),
            "opus" => Ok(Self::Opus),
            "aac" => Ok(Self::Aac),
            "flac" => Ok(Self::Flac),
            "wav" => Ok(Self::Wav),
            "pcm" => Ok(Self::Pcm),
            _ => Err(HttpError::InvalidRequest),
        }
    }
}

impl TryFrom<&str> for TtsAudioFormat {
    type Error = HttpError;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        value.parse()
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SynthesisParams {
    pub input: String,
    pub voice: Option<String>,
    pub model: Option<String>,
    pub response_format: Option<TtsAudioFormat>,
    pub speed: Option<f64>,
    pub instructions: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptionFormat {
    #[default]
    Json,
    Text,
    Srt,
    VerboseJson,
    Vtt,
}

impl TranscriptionFormat {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Text => "text",
            Self::Srt => "srt",
            Self::VerboseJson => "verbose_json",
            Self::Vtt => "vtt",
        }
    }

    pub const fn is_text(self) -> bool {
        matches!(self, Self::Text | Self::Srt | Self::Vtt)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TimestampGranularity {
    Word,
    Segment,
    Both,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechRecording {
    pub audio: Vec<u8>,
    pub filename: Option<String>,
    pub model: Option<String>,
    pub prompt: Option<String>,
    pub temperature: Option<f64>,
    pub response_format: Option<TranscriptionFormat>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeParams {
    #[serde(flatten)]
    pub recording: SpeechRecording,
    pub language: Option<String>,
    pub timestamp_granularity: Option<TimestampGranularity>,
    pub diarize: Option<bool>,
    pub max_speakers: Option<u32>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct Transcription {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segments: Option<Vec<TranscriptionSegment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub words: Option<Vec<TranscriptionWord>>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct TranscriptionSegment {
    pub id: u32,
    pub start: f64,
    pub end: f64,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct TranscriptionWord {
    pub word: String,
    pub start: f64,
    pub end: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
}

pub type AudioStream = Pin<Box<dyn Stream<Item = Result<Vec<u8>, HttpError>> + Send>>;

/// Settings for raw little-endian PCM16 mono input.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeStreamParams {
    pub sample_rate: Option<NonZeroU32>,
    pub language: Option<String>,
    pub model: Option<String>,
    pub prompt: Option<String>,
    pub diarize: Option<bool>,
    #[serde(skip)]
    pub cancellation: CancellationToken,
}

impl TranscribeStreamParams {
    pub fn sample_rate_hz(&self) -> NonZeroU32 {
        self.sample_rate
            .unwrap_or_else(|| NonZeroU32::new(16_000).expect("positive sample rate"))
    }
}

/// Interim and final results for the current speaker turn.
#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum TranscriptionStreamEvent {
    Partial {
        text: String,
    },
    Delta {
        text: String,
    },
    Final {
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        words: Option<Vec<TranscriptionWord>>,
    },
    TurnEnd,
    Error {
        message: String,
    },
}

pub type TranscriptionStream = Pin<Box<dyn Stream<Item = TranscriptionStreamEvent> + Send>>;

/// Normalize a provider event stream and release its underlying session on cancellation or error.
pub fn map_transcription_stream<E: Send + 'static>(
    events: Pin<Box<dyn Stream<Item = Result<E, HttpError>> + Send>>,
    cancellation: CancellationToken,
    map: impl Fn(E) -> TranscriptionStreamEvent + Send + 'static,
) -> TranscriptionStream {
    Box::pin(stream::unfold(
        Some((events, cancellation, map)),
        |state| async move {
            let (mut events, cancellation, map) = state?;
            let next = tokio::select! {
                biased;
                () = cancellation.cancelled() => return None,
                next = events.next() => next?,
            };
            match next {
                Ok(event) => Some((map(event), Some((events, cancellation, map)))),
                Err(error) => Some((
                    TranscriptionStreamEvent::Error {
                        message: error.to_string(),
                    },
                    None,
                )),
            }
        },
    ))
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiarizeParams {
    pub audio: Vec<u8>,
    pub filename: Option<String>,
    pub max_speakers: Option<NonZeroU32>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct DiarizationSegment {
    pub start: f64,
    pub end: f64,
    pub speaker: String,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct Diarization {
    pub segments: Vec<DiarizationSegment>,
}

/// Speech operations with typed options and provider-specific capabilities.
#[async_trait]
pub trait SpeechProvider: Send + Sync {
    fn name(&self) -> &str;

    async fn synthesize(&self, _params: &SpeechParams) -> Result<SpeechResult, HttpError> {
        Err(HttpError::InvalidRequest)
    }

    async fn stream(&self, _params: &SpeechParams) -> Result<AudioStream, HttpError> {
        Err(HttpError::InvalidRequest)
    }

    async fn list_voices(&self) -> Result<Vec<Voice>, HttpError> {
        Err(HttpError::InvalidRequest)
    }

    async fn synthesize_text(&self, params: &SynthesisParams) -> Result<SpeechResult, HttpError> {
        if params.instructions.is_some() {
            return Err(HttpError::InvalidRequest);
        }
        self.synthesize(&SpeechParams {
            text: params.input.clone(),
            voice_id: params.voice.clone().unwrap_or_default(),
            model: params.model.clone(),
            output_format: params
                .response_format
                .map(|format| format.as_str().to_owned()),
            speed: params.speed,
            ..SpeechParams::default()
        })
        .await
    }

    async fn transcribe(&self, _params: &TranscribeParams) -> Result<Transcription, HttpError> {
        Err(HttpError::InvalidRequest)
    }

    async fn translate(&self, _params: &SpeechRecording) -> Result<Transcription, HttpError> {
        Err(HttpError::InvalidRequest)
    }

    /// Whether streamed text is committed as append-only delta events.
    fn streaming_append_only(&self) -> bool {
        false
    }

    async fn transcribe_stream(
        &self,
        _audio: AudioStream,
        _params: TranscribeStreamParams,
    ) -> Result<TranscriptionStream, HttpError> {
        Err(HttpError::InvalidRequest)
    }

    async fn diarize(&self, _params: &DiarizeParams) -> Result<Diarization, HttpError> {
        Err(HttpError::InvalidRequest)
    }
}
