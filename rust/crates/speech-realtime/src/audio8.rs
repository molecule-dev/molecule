use async_trait::async_trait;
use futures_util::StreamExt;
use molecule_api::{
    ai_speech::{
        AudioStream, SpeechParams, SpeechProvider, SpeechResult, TranscribeParams,
        TranscribeStreamParams, Transcription, TranscriptionStream as CoreTranscriptionStream,
        Voice,
    },
    http::HttpError,
    secrets::{Definition, Definitions},
};
use serde_json::json;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;
use url::Url;

use crate::{
    AudioEncoding, DEFAULT_FINAL_TIMEOUT, Protocol, Result, SAMPLE_RATE, StreamOptions,
    TranscriptionEvent, TranscriptionStream, connect, core_stream, endpoint, frame_json,
    json_message, wav_audio,
};

pub const DEFAULT_AUDIO8_REALTIME_URL: &str = "ws://127.0.0.1:18191/v1/realtime";
pub const DEFAULT_AUDIO8_MODEL: &str = "audio8-asr-infinite";
pub const DEFAULT_TARGET_DELAY_MS: u16 = 480;

#[derive(Clone, Copy, Default)]
pub enum Audio8Language {
    #[default]
    English,
    Chinese,
}

impl Audio8Language {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::English => "en",
            Self::Chinese => "zh",
        }
    }

    pub fn parse(value: Option<&str>, fallback: Self) -> Result<Self> {
        let value = value.unwrap_or_default().to_ascii_lowercase();
        match value.split(['-', '_']).next().unwrap_or_default() {
            "" if value.is_empty() => Ok(fallback),
            "en" => Ok(Self::English),
            "zh" => Ok(Self::Chinese),
            _ => Err(HttpError::InvalidRequest),
        }
    }
}

pub fn target_delay(delay_ms: u16) -> Result<u16> {
    if (240..=560).contains(&delay_ms) && [80, 120, 160].iter().any(|clock| delay_ms % clock == 0) {
        Ok(delay_ms)
    } else {
        Err(HttpError::InvalidConfiguration)
    }
}

pub struct Audio8Config {
    pub endpoint: String,
    pub target_delay_ms: u16,
    pub default_language: Audio8Language,
    pub model: String,
    pub chunk_ms: u16,
    pub final_timeout: Duration,
}

impl Default for Audio8Config {
    fn default() -> Self {
        Self {
            endpoint: DEFAULT_AUDIO8_REALTIME_URL.into(),
            target_delay_ms: DEFAULT_TARGET_DELAY_MS,
            default_language: Audio8Language::English,
            model: DEFAULT_AUDIO8_MODEL.into(),
            chunk_ms: 100,
            final_timeout: DEFAULT_FINAL_TIMEOUT,
        }
    }
}

pub struct Audio8 {
    endpoint: Url,
    config: Audio8Config,
}

impl Audio8 {
    pub fn new(config: Audio8Config) -> Result<Self> {
        let endpoint = endpoint(&config.endpoint)?;
        target_delay(config.target_delay_ms)?;
        if !(1..=1000).contains(&config.chunk_ms) || config.model.is_empty() {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self { endpoint, config })
    }

    pub fn from_env() -> Result<Self> {
        let config = Audio8Config {
            endpoint: std::env::var("AUDIO8_REALTIME_URL")
                .ok()
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| DEFAULT_AUDIO8_REALTIME_URL.into()),
            target_delay_ms: std::env::var("AUDIO8_TARGET_DELAY_MS")
                .ok()
                .filter(|value| !value.is_empty())
                .map(|value| value.parse().map_err(|_| HttpError::InvalidConfiguration))
                .transpose()?
                .unwrap_or(DEFAULT_TARGET_DELAY_MS),
            ..Audio8Config::default()
        };
        Self::new(config)
    }

    pub fn register_secrets(definitions: &Definitions) {
        let mut url = Definition::required(
            "AUDIO8_REALTIME_URL",
            "Audio8-ASR-Infinite realtime URL — The WebSocket URL of your own Audio8 Docker Compose deployment. Defaults to ws://127.0.0.1:18191/v1/realtime.",
        );
        url.required = false;
        url.help_url = Some("https://github.com/Edge0-AI/Audio8-ASR-Infinite".into());
        url.example = Some(DEFAULT_AUDIO8_REALTIME_URL.into());
        definitions.register(url);

        let mut delay = Definition::required(
            "AUDIO8_TARGET_DELAY_MS",
            "Audio8-ASR-Infinite transcription delay — Milliseconds of look-ahead, 240–560 and a whole multiple of the server audio clock (80/120/160 ms). Defaults to 480.",
        );
        delay.required = false;
        delay.help_url = Some("https://github.com/Edge0-AI/Audio8-ASR-Infinite".into());
        delay.example = Some(DEFAULT_TARGET_DELAY_MS.to_string());
        definitions.register(delay);
    }

    pub const fn streaming_append_only(&self) -> bool {
        false
    }

    pub async fn transcribe_stream(
        &self,
        audio: AudioStream,
        options: StreamOptions,
    ) -> Result<TranscriptionStream> {
        let protocol = Audio8Protocol {
            language: Audio8Language::parse(
                options.language.as_deref(),
                self.config.default_language,
            )?,
            delay: self.config.target_delay_ms,
            model: options
                .model
                .clone()
                .unwrap_or_else(|| self.config.model.clone()),
        };
        let block_bytes = SAMPLE_RATE as usize * usize::from(self.config.chunk_ms) * 2 / 1000;
        connect(
            &self.endpoint,
            audio,
            options,
            protocol,
            block_bytes,
            self.config.final_timeout,
        )
        .await
    }
}

#[async_trait]
impl SpeechProvider for Audio8 {
    fn name(&self) -> &str {
        "audio8"
    }

    async fn synthesize(&self, _params: &SpeechParams) -> Result<SpeechResult> {
        Err(HttpError::InvalidRequest)
    }

    async fn stream(&self, _params: &SpeechParams) -> Result<AudioStream> {
        Err(HttpError::InvalidRequest)
    }

    async fn list_voices(&self) -> Result<Vec<Voice>> {
        Ok(Vec::new())
    }

    async fn transcribe_stream(
        &self,
        audio: AudioStream,
        params: TranscribeStreamParams,
    ) -> Result<CoreTranscriptionStream> {
        let options = StreamOptions::from_core(params);
        let cancellation = options.cancellation.clone();
        let events = Audio8::transcribe_stream(self, audio, options).await?;
        Ok(core_stream(events, cancellation))
    }

    async fn transcribe(&self, params: &TranscribeParams) -> Result<Transcription> {
        let language =
            Audio8Language::parse(params.language.as_deref(), self.config.default_language)?;
        let mut stream = self
            .transcribe_stream(
                wav_audio(&params.recording.audio)?,
                StreamOptions {
                    language: Some(language.as_str().into()),
                    model: params.recording.model.clone(),
                    ..StreamOptions::default()
                },
            )
            .await?;
        while let Some(event) = stream.next().await {
            if let TranscriptionEvent::Final { text } = event? {
                return Ok(Transcription {
                    text,
                    language: Some(language.as_str().into()),
                    ..Transcription::default()
                });
            }
        }
        Err(HttpError::Unavailable)
    }
}

struct Audio8Protocol {
    language: Audio8Language,
    delay: u16,
    model: String,
}

impl Protocol for Audio8Protocol {
    fn opening(&self) -> Vec<Message> {
        vec![
            json_message(&json!({
                "type": "session.update",
                "model": self.model,
                "language": self.language.as_str(),
                "target_delay_ms": self.delay,
            })),
            json_message(&json!({"type": "input_audio_buffer.commit", "final": false})),
        ]
    }

    fn audio_encoding(&self) -> AudioEncoding {
        AudioEncoding::Base64
    }

    fn end(&self) -> Message {
        json_message(&json!({"type": "input_audio_buffer.commit", "final": true}))
    }

    fn receive(&mut self, frame: Message) -> Result<(Vec<TranscriptionEvent>, bool)> {
        if frame.is_close() {
            return Err(HttpError::Unavailable);
        }
        let Some(message) = frame_json(frame) else {
            return Ok((Vec::new(), false));
        };
        match message["type"].as_str() {
            Some("transcription.delta") => {
                let text = message["delta"].as_str().unwrap_or_default();
                let events = (!text.is_empty())
                    .then(|| TranscriptionEvent::Partial { text: text.into() })
                    .into_iter()
                    .collect();
                Ok((events, false))
            }
            Some("transcription.done") => Ok((
                vec![TranscriptionEvent::Final {
                    text: message["text"].as_str().unwrap_or_default().into(),
                }],
                true,
            )),
            Some("error") => Err(HttpError::InvalidResponse),
            _ => Ok((Vec::new(), false)),
        }
    }
}
