use std::{mem, time::Duration};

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
use tokio_tungstenite::tungstenite::{Message, protocol::frame::coding::CloseCode};
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{
    AudioEncoding, DEFAULT_FINAL_TIMEOUT, MAX_TRANSCRIPT_BYTES, Protocol, Result, SAMPLE_RATE,
    StreamOptions, TranscriptionEvent, TranscriptionStream, connect, core_stream, endpoint,
    frame_json, json_message, wav_audio,
};

pub const DEFAULT_CONFUCIUS4_WS_URL: &str = "ws://127.0.0.1:8272/asr_stream_api_v1";
pub const CONFUCIUS4_EOS: &str = "YOUDAO_ONETIME_ASR_STREAM_EOS";
pub const MAX_SYSTEM_PROMPT_CHARS: usize = 4000;
pub const CLOSE_BAD_SECRET_KEY: u16 = 4401;

pub struct Confucius4Config {
    pub endpoint: String,
    pub default_language: String,
    pub system_prompt: Option<String>,
    pub use_vad: bool,
    pub mode: String,
    pub smooth: Option<bool>,
    pub final_timeout: Duration,
}

impl Default for Confucius4Config {
    fn default() -> Self {
        Self {
            endpoint: DEFAULT_CONFUCIUS4_WS_URL.into(),
            default_language: "zhen".into(),
            system_prompt: None,
            use_vad: false,
            mode: "slow".into(),
            smooth: None,
            final_timeout: DEFAULT_FINAL_TIMEOUT,
        }
    }
}

pub struct Confucius4 {
    endpoint: Url,
    config: Confucius4Config,
    server_key: Zeroizing<String>,
}

impl Confucius4 {
    pub fn new(config: Confucius4Config, server_key: Option<&str>) -> Result<Self> {
        let endpoint = endpoint(&config.endpoint)?;
        let server_key = server_key
            .filter(|key| !key.is_empty())
            .ok_or(HttpError::InvalidConfiguration)?;
        Ok(Self {
            endpoint,
            config,
            server_key: Zeroizing::new(server_key.into()),
        })
    }

    pub fn from_env() -> Result<Self> {
        let config = Confucius4Config {
            endpoint: std::env::var("CONFUCIUS4_WS_URL")
                .ok()
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| DEFAULT_CONFUCIUS4_WS_URL.into()),
            system_prompt: std::env::var("CONFUCIUS4_SYSTEM_PROMPT")
                .ok()
                .filter(|value| !value.is_empty()),
            ..Confucius4Config::default()
        };
        let key = std::env::var("CONFUCIUS4_SECRET_KEY")
            .ok()
            .map(Zeroizing::new);
        Self::new(config, key.as_deref().map(String::as_str))
    }

    pub fn register_secrets(definitions: &Definitions) {
        let mut url = Definition::required(
            "CONFUCIUS4_WS_URL",
            "Confucius4-R2T2 WebSocket URL — The URL of your own ws_server.py (./run_start_server.sh start … --port 8272). Defaults to ws://127.0.0.1:8272/asr_stream_api_v1.",
        );
        url.required = false;
        url.help_url = Some("https://github.com/netease-youdao/Confucius4-R2T2".into());
        url.example = Some(DEFAULT_CONFUCIUS4_WS_URL.into());
        definitions.register(url);

        let mut key = Definition::required(
            "CONFUCIUS4_SECRET_KEY",
            "Confucius4-R2T2 secret key — Supply the key configured for your speech server.",
        );
        key.help_url = Some("https://github.com/netease-youdao/Confucius4-R2T2".into());
        definitions.register(key);

        let mut prompt = Definition::required(
            "CONFUCIUS4_SYSTEM_PROMPT",
            "Confucius4-R2T2 context prompt — Optional context and hotwords sent as system_prompt (at most 4000 characters).",
        );
        prompt.required = false;
        prompt.help_url = Some("https://github.com/netease-youdao/Confucius4-R2T2".into());
        prompt.example = Some("Speakers discuss molecule.dev, Synthase and Fly.io.".into());
        definitions.register(prompt);
    }

    pub const fn streaming_append_only(&self) -> bool {
        true
    }

    pub async fn transcribe_stream(
        &self,
        audio: AudioStream,
        options: StreamOptions,
    ) -> Result<TranscriptionStream> {
        let prompt = options
            .prompt
            .as_deref()
            .or(self.config.system_prompt.as_deref());
        if prompt.is_some_and(|prompt| prompt.encode_utf16().count() > MAX_SYSTEM_PROMPT_CHARS) {
            return Err(HttpError::InvalidRequest);
        }
        let mut header = json!({
            "channels": 1,
            "sample_rate": SAMPLE_RATE,
            "requestId": Uuid::new_v4().to_string(),
            "language": options.language.as_ref().unwrap_or(&self.config.default_language),
            "use_vad": self.config.use_vad,
            "secret_key": self.server_key.as_str(),
            "mode": self.config.mode,
        });
        if let Some(smooth) = self.config.smooth {
            header["smooth"] = json!(smooth);
        }
        if let Some(prompt) = prompt.filter(|prompt| !prompt.is_empty()) {
            header["system_prompt"] = json!(prompt);
        }
        let protocol = Confucius4Protocol {
            header: json_message(&header),
            segment: String::new(),
        };
        let block_bytes = SAMPLE_RATE as usize * 160 * 2 / 1000;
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
impl SpeechProvider for Confucius4 {
    fn name(&self) -> &str {
        "confucius4"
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

    fn streaming_append_only(&self) -> bool {
        true
    }

    async fn transcribe_stream(
        &self,
        audio: AudioStream,
        params: TranscribeStreamParams,
    ) -> Result<CoreTranscriptionStream> {
        let options = StreamOptions::from_core(params);
        let cancellation = options.cancellation.clone();
        let events = Confucius4::transcribe_stream(self, audio, options).await?;
        Ok(core_stream(events, cancellation))
    }

    async fn transcribe(&self, params: &TranscribeParams) -> Result<Transcription> {
        let mut stream = self
            .transcribe_stream(
                wav_audio(&params.recording.audio)?,
                StreamOptions {
                    language: params.language.clone(),
                    prompt: params.recording.prompt.clone(),
                    ..StreamOptions::default()
                },
            )
            .await?;
        let mut output = String::new();
        while let Some(event) = stream.next().await {
            if let TranscriptionEvent::Final { text } = event? {
                if output.len() + text.len() > MAX_TRANSCRIPT_BYTES {
                    return Err(HttpError::InvalidResponse);
                }
                output.push_str(&text);
            }
        }
        Ok(Transcription {
            text: output,
            ..Transcription::default()
        })
    }
}

struct Confucius4Protocol {
    header: Message,
    segment: String,
}

impl Confucius4Protocol {
    fn settle(&mut self, events: &mut Vec<TranscriptionEvent>) {
        if !self.segment.is_empty() {
            events.push(TranscriptionEvent::Final {
                text: mem::take(&mut self.segment),
            });
        }
    }
}

impl Protocol for Confucius4Protocol {
    fn opening(&self) -> Vec<Message> {
        vec![self.header.clone()]
    }

    fn audio_encoding(&self) -> AudioEncoding {
        AudioEncoding::Binary
    }

    fn end(&self) -> Message {
        Message::Text(CONFUCIUS4_EOS.into())
    }

    fn receive(&mut self, frame: Message) -> Result<(Vec<TranscriptionEvent>, bool)> {
        let mut events = Vec::new();
        if let Message::Close(close) = frame {
            return match close.map(|close| close.code) {
                Some(CloseCode::Normal) => {
                    self.settle(&mut events);
                    Ok((events, true))
                }
                Some(code) if u16::from(code) == CLOSE_BAD_SECRET_KEY => {
                    Err(HttpError::Rejected(CLOSE_BAD_SECRET_KEY))
                }
                _ => Err(HttpError::Unavailable),
            };
        }
        let Some(message) = frame_json(frame) else {
            return Ok((events, false));
        };
        if message["status"] == "error" {
            return Err(HttpError::InvalidResponse);
        }
        let update = &message["msg"];
        if let Some(text) = update["text"].as_str().filter(|text| !text.is_empty()) {
            if self.segment.len() + text.len() > MAX_TRANSCRIPT_BYTES {
                return Err(HttpError::InvalidResponse);
            }
            self.segment.push_str(text);
            events.push(TranscriptionEvent::Delta { text: text.into() });
        }
        if update["reset"].as_bool() == Some(true) {
            self.settle(&mut events);
            events.push(TranscriptionEvent::TurnEnd);
        }
        Ok((events, false))
    }
}
