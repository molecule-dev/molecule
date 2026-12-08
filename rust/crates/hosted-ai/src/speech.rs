use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::stream;
use http::HeaderValue;
use molecule_api::{
    ai_speech::{
        AudioStream, SpeechParams, SpeechProvider, SpeechResult, SynthesisParams, TranscribeParams,
        Transcription, Voice,
    },
    http::HttpError,
};
use serde::{Deserialize, Serialize};

use crate::{Gateway, GatewayConfig, ServiceError};

pub const MAX_SYNTHESIS_CHARS: usize = 4096;
pub const MAX_TRANSCRIPTION_BYTES: usize = 12 * 1024 * 1024;
const MISSING_KEY: &str = "hostedServices.error.tokenInvalid";
const TOO_LARGE: &str = "hostedServices.error.inputTooLarge";

const VOICES: [(&str, &str); 9] = [
    ("alloy", "Alloy"),
    ("ash", "Ash"),
    ("coral", "Coral"),
    ("echo", "Echo"),
    ("fable", "Fable"),
    ("nova", "Nova"),
    ("onyx", "Onyx"),
    ("sage", "Sage"),
    ("shimmer", "Shimmer"),
];

pub struct SpeechConfig {
    pub gateway: GatewayConfig,
    pub default_voice: String,
    pub default_model: String,
}

impl Default for SpeechConfig {
    fn default() -> Self {
        Self {
            gateway: GatewayConfig::default(),
            default_voice: "alloy".to_owned(),
            default_model: "tts-1".to_owned(),
        }
    }
}

pub struct Speech {
    gateway: Gateway,
    voice: String,
    model: String,
}

impl Speech {
    pub fn new(key: Option<&str>, config: SpeechConfig) -> Result<Self, HttpError> {
        if config.default_voice.trim().is_empty() || config.default_model.trim().is_empty() {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self {
            gateway: Gateway::new(key, config.gateway)?,
            voice: config.default_voice,
            model: config.default_model,
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        Self::new(
            std::env::var("MOLECULE_API_KEY").ok().as_deref(),
            SpeechConfig {
                gateway: GatewayConfig::environment(),
                ..SpeechConfig::default()
            },
        )
    }

    pub async fn synthesize_audio(
        &self,
        params: &SpeechParams,
    ) -> Result<SpeechResult, ServiceError> {
        if params.text.encode_utf16().count() > MAX_SYNTHESIS_CHARS {
            return Err(ServiceError::refused(413, Some(TOO_LARGE)));
        }
        if params.text.trim().is_empty()
            || params
                .speed
                .is_some_and(|speed| !speed.is_finite() || speed <= 0.0)
        {
            return Err(ServiceError::refused(
                400,
                Some("hostedServices.error.invalidInput"),
            ));
        }
        let voice = if params.voice_id.is_empty() {
            &self.voice
        } else {
            &params.voice_id
        };
        let input = Synthesis {
            input: &params.text,
            voice,
            model: params.model.as_deref().unwrap_or(&self.model),
            response_format: params
                .output_format
                .as_deref()
                .filter(|value| !value.is_empty()),
            speed: params.speed,
        };
        let result: Audio = self
            .gateway
            .post("speech", "synthesize", &input, MISSING_KEY)
            .await?;
        let audio = STANDARD
            .decode(result.audio)
            .map_err(|_| HttpError::InvalidResponse)?;
        let valid_type = result.content_type.starts_with("audio/")
            || result.content_type == "application/octet-stream";
        if audio.is_empty() || !valid_type || HeaderValue::from_str(&result.content_type).is_err() {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(SpeechResult {
            audio,
            content_type: result.content_type,
        })
    }

    pub async fn transcribe_audio(
        &self,
        params: &TranscribeParams,
    ) -> Result<Transcription, ServiceError> {
        if params.recording.audio.len() > MAX_TRANSCRIPTION_BYTES {
            return Err(ServiceError::refused(413, Some(TOO_LARGE)));
        }
        if params.recording.audio.is_empty() {
            return Err(ServiceError::refused(
                400,
                Some("hostedServices.error.invalidInput"),
            ));
        }
        let input = Recording {
            audio: STANDARD.encode(&params.recording.audio),
            filename: nonempty(params.recording.filename.as_deref()),
            model: nonempty(params.recording.model.as_deref()),
            language: nonempty(params.language.as_deref()),
            prompt: nonempty(params.recording.prompt.as_deref()),
        };
        let result: Transcription = self
            .gateway
            .post("speech", "transcribe", &input, MISSING_KEY)
            .await?;
        if result
            .duration
            .is_some_and(|duration| duration < 0.0 || !duration.is_finite())
            || result.segments.as_ref().is_some_and(|segments| {
                segments
                    .iter()
                    .any(|segment| !interval(segment.start, segment.end))
            })
            || result
                .words
                .as_ref()
                .is_some_and(|words| words.iter().any(|word| !interval(word.start, word.end)))
        {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(result)
    }
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}

fn interval(start: f64, end: f64) -> bool {
    start.is_finite() && end.is_finite() && start >= 0.0 && end >= start
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Synthesis<'a> {
    input: &'a str,
    voice: &'a str,
    model: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_format: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    speed: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Audio {
    audio: String,
    content_type: String,
}

#[derive(Serialize)]
struct Recording<'a> {
    audio: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    filename: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    prompt: Option<&'a str>,
}

#[async_trait]
impl SpeechProvider for Speech {
    fn name(&self) -> &str {
        "molecule"
    }

    async fn synthesize(&self, params: &SpeechParams) -> Result<SpeechResult, HttpError> {
        self.synthesize_audio(params)
            .await
            .map_err(|error| error.kind)
    }

    async fn stream(&self, params: &SpeechParams) -> Result<AudioStream, HttpError> {
        let audio = self.synthesize(params).await?.audio;
        Ok(Box::pin(stream::iter([Ok(audio)])))
    }

    async fn list_voices(&self) -> Result<Vec<Voice>, HttpError> {
        Ok(VOICES
            .iter()
            .map(|(id, name)| Voice {
                voice_id: (*id).to_owned(),
                name: (*name).to_owned(),
                category: None,
                labels: None,
                languages: None,
                preview_url: None,
            })
            .collect())
    }

    async fn synthesize_text(&self, params: &SynthesisParams) -> Result<SpeechResult, HttpError> {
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

    async fn transcribe(&self, params: &TranscribeParams) -> Result<Transcription, HttpError> {
        self.transcribe_audio(params)
            .await
            .map_err(|error| error.kind)
    }
}
