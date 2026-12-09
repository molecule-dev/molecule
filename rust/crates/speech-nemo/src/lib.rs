//! NeMo speech server transcription and speaker diarization.

mod realtime;
mod wave;

use std::time::Duration;

use async_trait::async_trait;
use http::{HeaderValue, Method, header};
use molecule_api::{
    ai_speech::{
        AudioStream, Diarization, DiarizationSegment, DiarizeParams, SpeechParams, SpeechProvider,
        SpeechResult, TranscribeParams, TranscribeStreamParams, Transcription, TranscriptionFormat,
        TranscriptionSegment, TranscriptionStream as CoreTranscriptionStream,
        TranscriptionStreamEvent, TranscriptionWord, Voice, map_transcription_stream,
    },
    http::HttpError,
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, body, json, send};
use reqwest::multipart::{Form, Part};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

pub use realtime::{RealtimeOptions, TranscriptionEvent, TranscriptionStream};
pub use wave::{SAMPLE_RATE, target_wave};

pub const DEFAULT_URL: &str = "http://127.0.0.1:8080";
pub const MAX_DIARIZATION_SPEAKERS: u32 = 8;
type Result<T> = std::result::Result<T, HttpError>;

pub struct Config {
    pub endpoint: String,
    pub default_model: Option<String>,
    pub timeout: Duration,
    pub session_update: Option<Value>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            endpoint: DEFAULT_URL.into(),
            default_model: None,
            timeout: Duration::from_secs(300),
            session_update: None,
        }
    }
}

pub struct NemoSpeech {
    client: ServiceClient,
    default_model: Option<String>,
    websocket: Url,
    authorization: Option<HeaderValue>,
    session_update: Option<Value>,
}

impl NemoSpeech {
    pub fn new(config: Config, key: Option<&str>) -> Result<Self> {
        let endpoint = config.endpoint.trim().trim_end_matches('/');
        let endpoint = endpoint.strip_suffix("/v1").unwrap_or(endpoint);
        let url = Url::parse(endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&url) {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential = key
            .filter(|key| !key.is_empty())
            .map(|key| (header::AUTHORIZATION, format!("Bearer {key}")));
        let authorization = credential
            .as_ref()
            .map(|(_, value)| {
                let mut value =
                    HeaderValue::from_str(value).map_err(|_| HttpError::InvalidConfiguration)?;
                value.set_sensitive(true);
                Ok::<_, HttpError>(value)
            })
            .transpose()?;
        let client = ServiceClient::new(url.as_str(), credential, config.timeout)?;
        let mut websocket = url;
        websocket
            .set_scheme(if websocket.scheme() == "https" {
                "wss"
            } else {
                "ws"
            })
            .map_err(|_| HttpError::InvalidConfiguration)?;
        websocket
            .path_segments_mut()
            .map_err(|_| HttpError::InvalidConfiguration)?
            .pop_if_empty()
            .extend(["v1", "audio", "transcriptions", "realtime"]);
        Ok(Self {
            client,
            websocket,
            authorization,
            default_model: config.default_model,
            session_update: config.session_update,
        })
    }

    pub fn from_env() -> Result<Self> {
        let config = Config {
            endpoint: std::env::var("NEMO_SPEECH_URL").unwrap_or_else(|_| DEFAULT_URL.into()),
            ..Config::default()
        };
        Self::new(config, std::env::var("NEMO_SPEECH_API_KEY").ok().as_deref())
    }

    pub async fn diarize(
        &self,
        audio: &[u8],
        max_speakers: Option<u32>,
    ) -> Result<Vec<DiarizationSpan>> {
        validate_speakers(max_speakers)?;
        let reply: RawDiarization =
            json(self.request("diarizations", audio_form(audio)?).await?).await?;
        let mut output = reply
            .segments
            .into_iter()
            .map(|span| DiarizationSpan {
                start: span.start,
                end: span.end,
                speaker: speaker_label(&span.speaker).unwrap_or_else(|| "speaker_unknown".into()),
            })
            .collect::<Vec<_>>();
        output.sort_by(|a, b| a.start.total_cmp(&b.start));
        Ok(output)
    }

    async fn request(&self, operation: &str, form: Form) -> Result<molecule_api_http::Incoming> {
        let request = self
            .client
            .request(Method::POST, &["v1", "audio", operation])?
            .multipart(form);
        accepted(send(request).await?)
    }
}

#[async_trait]
impl SpeechProvider for NemoSpeech {
    fn name(&self) -> &str {
        "nemo-speech"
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
        let options = RealtimeOptions {
            sample_rate: params.sample_rate_hz().get(),
            ..RealtimeOptions::default()
        };
        let events = tokio::select! {
            biased;
            () = params.cancellation.cancelled() => return Ok(Box::pin(futures_util::stream::empty())),
            result = NemoSpeech::transcribe_stream(self, audio, options) => result?,
        };
        Ok(map_transcription_stream(
            events,
            params.cancellation,
            |event| match event {
                TranscriptionEvent::Partial { text } => TranscriptionStreamEvent::Partial { text },
                TranscriptionEvent::Final { text, words } => TranscriptionStreamEvent::Final {
                    text,
                    words: (!words.is_empty()).then_some(words),
                },
            },
        ))
    }

    async fn diarize(&self, params: &DiarizeParams) -> Result<Diarization> {
        let spans = NemoSpeech::diarize(
            self,
            &params.audio,
            params.max_speakers.map(std::num::NonZeroU32::get),
        )
        .await?;
        Ok(Diarization {
            segments: spans
                .into_iter()
                .map(|span| DiarizationSegment {
                    start: span.start,
                    end: span.end,
                    speaker: span.speaker,
                })
                .collect(),
        })
    }

    async fn transcribe(&self, params: &TranscribeParams) -> Result<Transcription> {
        validate_speakers(params.max_speakers)?;
        let diarize = params.diarize.unwrap_or(false);
        let format = params
            .recording
            .response_format
            .unwrap_or(TranscriptionFormat::VerboseJson);
        if diarize && format != TranscriptionFormat::VerboseJson {
            return Err(HttpError::InvalidRequest);
        }
        let mut form =
            audio_form(&params.recording.audio)?.text("response_format", format.as_str());
        if let Some(model) = params
            .recording
            .model
            .as_ref()
            .or(self.default_model.as_ref())
        {
            form = form.text("model", model.clone());
        }
        if let Some(language) = &params.language {
            form = form.text("language", language.clone());
        }
        if diarize {
            form = form.text("diarization", "true");
        }
        let reply = self.request("transcriptions", form).await?;
        if format.is_text() {
            let text =
                String::from_utf8(body(reply).await?).map_err(|_| HttpError::InvalidResponse)?;
            return Ok(Transcription {
                text,
                ..Transcription::default()
            });
        }
        let reply: RawTranscription = json(reply).await?;
        let words = reply.words.map(map_words);
        let segments = words.as_deref().and_then(segments);
        Ok(Transcription {
            text: reply.text,
            words,
            segments,
            ..Transcription::default()
        })
    }
}

#[derive(Deserialize)]
struct RawTranscription {
    #[serde(default)]
    text: String,
    words: Option<Vec<RawWord>>,
}

#[derive(Deserialize)]
struct RawWord {
    #[serde(default)]
    word: String,
    #[serde(default)]
    start: f64,
    #[serde(default)]
    end: f64,
    #[serde(default)]
    speaker: Value,
}

#[derive(Deserialize)]
struct RawDiarization {
    #[serde(default)]
    segments: Vec<RawSpan>,
}

#[derive(Deserialize)]
struct RawSpan {
    #[serde(default)]
    start: f64,
    #[serde(default)]
    end: f64,
    #[serde(default)]
    speaker: Value,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DiarizationSpan {
    pub start: f64,
    pub end: f64,
    pub speaker: String,
}

fn audio_form(bytes: &[u8]) -> Result<Form> {
    let part = Part::bytes(target_wave(bytes)?)
        .file_name("audio.wav")
        .mime_str("audio/wav")
        .map_err(|_| HttpError::InvalidRequest)?;
    Ok(Form::new().part("file", part))
}

fn validate_speakers(max_speakers: Option<u32>) -> Result<()> {
    if max_speakers.is_some_and(|maximum| !(1..=MAX_DIARIZATION_SPEAKERS).contains(&maximum)) {
        return Err(HttpError::InvalidRequest);
    }
    Ok(())
}

pub fn speaker_label(raw: &Value) -> Option<String> {
    if let Some(number) = raw.as_u64() {
        return Some(format!("speaker_{number}"));
    }
    let name = raw.as_str()?.trim();
    if name.is_empty() {
        return None;
    }
    let normalized = name.to_ascii_lowercase();
    let suffix = normalized
        .strip_prefix("speaker")
        .map_or(normalized.as_str(), |rest| {
            rest.trim_start_matches(['_', ' ', '-'])
        });
    Some(match suffix.parse::<u64>() {
        Ok(number) => format!("speaker_{number}"),
        Err(_) => name.into(),
    })
}

fn segments(words: &[TranscriptionWord]) -> Option<Vec<TranscriptionSegment>> {
    if !words.iter().any(|word| word.speaker.is_some()) {
        return None;
    }
    let mut output: Vec<TranscriptionSegment> = Vec::new();
    for word in words {
        if let Some(current) = output
            .last_mut()
            .filter(|current| current.speaker == word.speaker)
        {
            current.end = word.end;
            current.text.push(' ');
            current.text.push_str(word.word.trim());
        } else {
            output.push(TranscriptionSegment {
                id: output.len() as u32,
                start: word.start,
                end: word.end,
                text: word.word.trim().into(),
                speaker: word.speaker.clone(),
            });
        }
    }
    Some(output)
}

fn map_words(words: Vec<RawWord>) -> Vec<TranscriptionWord> {
    words
        .into_iter()
        .map(|raw| TranscriptionWord {
            word: raw.word,
            start: raw.start,
            end: raw.end,
            speaker: speaker_label(&raw.speaker),
        })
        .collect()
}
