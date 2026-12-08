//! Provider-neutral speech synthesis, transcription, and streamed audio.

pub mod pcm;

use std::collections::BTreeMap;
use std::pin::Pin;

use async_trait::async_trait;
use futures_util::Stream;
use serde::{Deserialize, Serialize};

use crate::bond::Category;
use crate::http::HttpError;

pub const SPEECH: Category<dyn SpeechProvider> = Category::new("ai-speech");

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

impl TryFrom<&str> for TtsAudioFormat {
    type Error = HttpError;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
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
    Json,
    Text,
    Srt,
    #[default]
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

/// Speech operations with typed options and provider-specific capabilities.
#[async_trait]
pub trait SpeechProvider: Send + Sync {
    fn name(&self) -> &str;
    async fn synthesize(&self, params: &SpeechParams) -> Result<SpeechResult, HttpError>;
    async fn stream(&self, params: &SpeechParams) -> Result<AudioStream, HttpError>;
    async fn list_voices(&self) -> Result<Vec<Voice>, HttpError>;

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
}
