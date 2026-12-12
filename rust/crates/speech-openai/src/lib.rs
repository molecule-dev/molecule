//! OpenAI text-to-speech and Whisper transcription and translation.

use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::stream;
use http::{Method, header};
use molecule_api::{
    ai_speech::{
        AudioStream, SpeechParams, SpeechProvider, SpeechRecording, SpeechResult, SynthesisParams,
        TimestampGranularity, TranscribeParams, Transcription, TranscriptionFormat, TtsAudioFormat,
        Voice,
    },
    http::HttpError,
};
use molecule_api_http::{
    Incoming, ServiceClient,
    ai_transport::{retry_after, secure_endpoint},
    body, json, send,
};
use reqwest::{
    Body, RequestBuilder,
    multipart::{Form, Part},
};
use serde::Serialize;
use url::Url;

const API_URL: &str = "https://api.openai.com";
const MAX_RETRIES: u64 = 3;
const MAX_RECORDING_BYTES: usize = 25 * 1024 * 1024;
const MAX_STREAM_BYTES: usize = 64 * 1024 * 1024;

type Result<T> = std::result::Result<T, HttpError>;

pub struct Options {
    pub base_url: String,
    pub default_tts_model: String,
    pub default_stt_model: String,
    pub default_voice: String,
    pub default_format: TtsAudioFormat,
    pub default_speed: f64,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            base_url: API_URL.to_owned(),
            default_tts_model: "tts-1".to_owned(),
            default_stt_model: "whisper-1".to_owned(),
            default_voice: "alloy".to_owned(),
            default_format: TtsAudioFormat::Mp3,
            default_speed: 1.0,
            timeout: Duration::from_secs(60),
        }
    }
}

pub struct OpenAiSpeech {
    http: ServiceClient,
    options: Options,
}

impl OpenAiSpeech {
    pub fn new(api_key: &str, options: Options) -> Result<Self> {
        let endpoint =
            Url::parse(&options.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if api_key.trim().is_empty()
            || !secure_endpoint(&endpoint)
            || !valid_speed(options.default_speed)
            || [
                &options.default_tts_model,
                &options.default_stt_model,
                &options.default_voice,
            ]
            .into_iter()
            .any(|value| value.trim().is_empty())
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let http = ServiceClient::new(
            endpoint.as_str(),
            Some((header::AUTHORIZATION, format!("Bearer {api_key}"))),
            options.timeout,
        )?;
        Ok(Self { http, options })
    }

    pub fn from_env() -> Result<Self> {
        let key = std::env::var("OPENAI_API_KEY").map_err(|_| HttpError::InvalidConfiguration)?;
        let mut options = Options::default();
        if let Ok(endpoint) = std::env::var("OPENAI_BASE_URL") {
            options.base_url = endpoint;
        }
        Self::new(&key, options)
    }

    async fn synthesize_request(
        &self,
        params: &SynthesisParams,
    ) -> Result<(Incoming, TtsAudioFormat)> {
        let format = params
            .response_format
            .unwrap_or(self.options.default_format);
        let request = SpeechBody {
            model: params
                .model
                .as_deref()
                .unwrap_or(&self.options.default_tts_model),
            input: &params.input,
            voice: params
                .voice
                .as_deref()
                .unwrap_or(&self.options.default_voice),
            response_format: format.as_str(),
            speed: params.speed.unwrap_or(self.options.default_speed),
            instructions: params.instructions.as_deref(),
        };
        if [request.input, request.model, request.voice]
            .into_iter()
            .any(|value| value.trim().is_empty())
            || !valid_speed(request.speed)
        {
            return Err(HttpError::InvalidRequest);
        }
        let response = self
            .request("speech", |builder| builder.json(&request))
            .await?;
        Ok((response, format))
    }

    async fn recognize(
        &self,
        recording: &SpeechRecording,
        transcription: Option<&TranscribeParams>,
    ) -> Result<Transcription> {
        let parameters =
            RecordingForm::new(recording, &self.options.default_stt_model, transcription)?;
        let endpoint = if transcription.is_some() {
            "transcriptions"
        } else {
            "translations"
        };
        let response = self
            .request(endpoint, |builder| builder.multipart(parameters.form()))
            .await?;
        if parameters.format.is_text() {
            let text =
                String::from_utf8(body(response).await?).map_err(|_| HttpError::InvalidResponse)?;
            return Ok(Transcription {
                text,
                ..Transcription::default()
            });
        }
        let mut result: Transcription = json(response).await?;
        if transcription.is_none() {
            result.words = None;
        }
        Ok(result)
    }

    async fn request(
        &self,
        action: &str,
        attach_body: impl Fn(RequestBuilder) -> RequestBuilder,
    ) -> Result<Incoming> {
        for attempt in 0..=MAX_RETRIES {
            let request = attach_body(self.http.request(Method::POST, &["v1", "audio", action])?);
            let response = send(request).await?;
            let status = response.status();
            if status.is_success() {
                return Ok(response);
            }
            if attempt == MAX_RETRIES || !matches!(status.as_u16(), 429 | 503 | 529) {
                return Err(HttpError::Rejected(status.as_u16()));
            }
            let delay = retry_after(response.headers().get(header::RETRY_AFTER), attempt);
            drop(response);
            tokio::time::sleep(delay).await;
        }
        Err(HttpError::Unavailable)
    }
}

#[async_trait]
impl SpeechProvider for OpenAiSpeech {
    fn name(&self) -> &str {
        "openai"
    }

    async fn synthesize(&self, params: &SpeechParams) -> Result<SpeechResult> {
        self.synthesize_text(&standard_synthesis(params)?).await
    }

    async fn synthesize_text(&self, params: &SynthesisParams) -> Result<SpeechResult> {
        let (response, format) = self.synthesize_request(params).await?;
        let audio = body(response).await?;
        if audio.is_empty() {
            return Err(HttpError::InvalidResponse);
        }
        Ok(SpeechResult {
            audio,
            content_type: format.content_type().to_owned(),
        })
    }

    async fn stream(&self, params: &SpeechParams) -> Result<AudioStream> {
        let (response, _) = self
            .synthesize_request(&standard_synthesis(params)?)
            .await?;
        if response
            .content_length()
            .is_some_and(|length| length > MAX_STREAM_BYTES as u64)
        {
            return Err(HttpError::InvalidResponse);
        }
        Ok(Box::pin(stream::try_unfold(
            (response, 0_usize),
            |(mut response, seen)| async move {
                let chunk = response.chunk().await.map_err(|error| {
                    if error.is_timeout() {
                        HttpError::TimedOut
                    } else {
                        HttpError::Unavailable
                    }
                })?;
                match chunk {
                    Some(chunk) if chunk.len() <= MAX_STREAM_BYTES - seen => {
                        let count = seen + chunk.len();
                        Ok(Some((chunk.to_vec(), (response, count))))
                    }
                    None if seen > 0 => Ok(None),
                    _ => Err(HttpError::InvalidResponse),
                }
            },
        )))
    }

    async fn list_voices(&self) -> Result<Vec<Voice>> {
        Err(HttpError::InvalidRequest)
    }

    async fn transcribe(&self, params: &TranscribeParams) -> Result<Transcription> {
        self.recognize(&params.recording, Some(params)).await
    }

    async fn translate(&self, params: &SpeechRecording) -> Result<Transcription> {
        self.recognize(params, None).await
    }
}

fn valid_speed(speed: f64) -> bool {
    (0.25..=4.0).contains(&speed)
}

fn standard_synthesis(params: &SpeechParams) -> Result<SynthesisParams> {
    Ok(SynthesisParams {
        input: params.text.clone(),
        voice: (!params.voice_id.is_empty()).then(|| params.voice_id.clone()),
        model: params.model.clone(),
        response_format: params
            .output_format
            .as_deref()
            .map(TtsAudioFormat::try_from)
            .transpose()?,
        speed: params.speed,
        instructions: None,
    })
}

#[derive(Serialize)]
struct SpeechBody<'a> {
    model: &'a str,
    input: &'a str,
    voice: &'a str,
    response_format: &'static str,
    speed: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    instructions: Option<&'a str>,
}

struct RecordingForm<'a> {
    audio: Bytes,
    filename: &'a str,
    model: &'a str,
    format: TranscriptionFormat,
    prompt: Option<&'a str>,
    temperature: Option<f64>,
    language: Option<&'a str>,
    timestamps: Option<TimestampGranularity>,
}

impl<'a> RecordingForm<'a> {
    fn new(
        recording: &'a SpeechRecording,
        default_model: &'a str,
        transcription: Option<&'a TranscribeParams>,
    ) -> Result<Self> {
        let filename = recording.filename.as_deref().unwrap_or("audio.wav");
        let model = recording.model.as_deref().unwrap_or(default_model);
        if recording.audio.is_empty()
            || recording.audio.len() > MAX_RECORDING_BYTES
            || filename.is_empty()
            || filename.contains(['/', '\\', '\r', '\n', '\0'])
            || model.trim().is_empty()
            || recording
                .temperature
                .is_some_and(|value| !(0.0..=1.0).contains(&value))
        {
            return Err(HttpError::InvalidRequest);
        }
        Ok(Self {
            audio: Bytes::copy_from_slice(&recording.audio),
            filename,
            model,
            format: recording
                .response_format
                .unwrap_or(TranscriptionFormat::VerboseJson),
            prompt: recording.prompt.as_deref(),
            temperature: recording.temperature,
            language: transcription.and_then(|data| data.language.as_deref()),
            timestamps: transcription.and_then(|data| data.timestamp_granularity),
        })
    }

    fn form(&self) -> Form {
        let audio =
            Part::stream_with_length(Body::from(self.audio.clone()), self.audio.len() as u64)
                .file_name(self.filename.to_owned());
        let mut form = Form::new()
            .part("file", audio)
            .text("model", self.model.to_owned())
            .text("response_format", self.format.as_str());
        for (key, value) in [("prompt", self.prompt), ("language", self.language)] {
            if let Some(value) = value {
                form = form.text(key, value.to_owned());
            }
        }
        if let Some(temperature) = self.temperature {
            form = form.text("temperature", temperature.to_string());
        }
        for value in match self.timestamps {
            Some(TimestampGranularity::Word) => &["word"][..],
            Some(TimestampGranularity::Segment) => &["segment"][..],
            Some(TimestampGranularity::Both) => &["word", "segment"][..],
            None => &[],
        } {
            form = form.text("timestamp_granularities[]", *value);
        }
        form
    }
}
