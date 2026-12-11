//! ElevenLabs text-to-speech, streaming audio, and voice listing.

use std::collections::BTreeMap;
use std::time::Duration;

use async_trait::async_trait;
use futures_util::stream;
use http::{HeaderName, Method, header};
use molecule_api::ai_speech::{AudioStream, SpeechParams, SpeechProvider, SpeechResult, Voice};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions};
use molecule_api_http::ai_transport::{retry_after, secure_endpoint};
use molecule_api_http::{Incoming, ServiceClient, body, json, send};
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;

pub const DEFAULT_VOICE_ID: &str = "JBFqnCBsd6RMkjVDRZzb";
const API_KEY: &str = "ELEVENLABS_API_KEY";
const MAX_STREAM_BYTES: usize = 64 * 1024 * 1024;

pub struct Options {
    pub base_url: String,
    pub voice_id: String,
    pub model: String,
    pub output_format: String,
    pub stability: f64,
    pub similarity_boost: f64,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            base_url: "https://api.elevenlabs.io".to_owned(),
            voice_id: DEFAULT_VOICE_ID.to_owned(),
            model: "eleven_multilingual_v2".to_owned(),
            output_format: "mp3_44100_128".to_owned(),
            stability: 0.5,
            similarity_boost: 0.75,
            timeout: Duration::from_secs(60),
        }
    }
}

pub struct ElevenLabs {
    http: ServiceClient,
    options: Options,
}

impl ElevenLabs {
    pub fn new(key: &str, options: Options) -> Result<Self, HttpError> {
        let endpoint =
            Url::parse(&options.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if key.is_empty()
            || !secure_endpoint(&endpoint)
            || options.voice_id.is_empty()
            || options.model.is_empty()
            || options.output_format.is_empty()
            || !in_unit_range(options.stability)
            || !in_unit_range(options.similarity_boost)
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential = Some((HeaderName::from_static("xi-api-key"), key.to_owned()));
        let http = ServiceClient::new(endpoint.as_str(), credential, options.timeout)?;
        Ok(Self { http, options })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var(API_KEY).map_err(|_| HttpError::InvalidConfiguration)?;
        let mut options = Options::default();
        if let Ok(url) = std::env::var("ELEVENLABS_BASE_URL") {
            options.base_url = url;
        }
        Self::new(&key, options)
    }

    pub fn register_secrets(definitions: &Definitions) {
        let mut key = Definition::required(
            API_KEY,
            "ElevenLabs API key — Create an API key in ElevenLabs under Settings → API keys.",
        );
        key.help_url = Some("https://elevenlabs.io/app/settings/api-keys".into());
        key.example = Some("sk_...".into());
        definitions.register(key);
    }

    async fn audio(&self, params: &SpeechParams, streaming: bool) -> Result<Incoming, HttpError> {
        let voice = if params.voice_id.is_empty() {
            &self.options.voice_id
        } else {
            &params.voice_id
        };
        let mut path = vec!["v1", "text-to-speech", voice];
        if streaming {
            path.push("stream");
        }
        let stability = params.stability.unwrap_or(self.options.stability);
        let similarity = params
            .similarity_boost
            .unwrap_or(self.options.similarity_boost);
        if params.text.trim().is_empty()
            || !in_unit_range(stability)
            || !in_unit_range(similarity)
            || params.style.is_some_and(|style| !in_unit_range(style))
            || params
                .speed
                .is_some_and(|speed| !speed.is_finite() || speed <= 0.0)
        {
            return Err(HttpError::InvalidRequest);
        }
        let mut settings = json!({"stability":stability,"similarity_boost":similarity});
        if let Some(value) = params.style {
            settings["style"] = value.into();
        }
        if let Some(value) = params.use_speaker_boost {
            settings["use_speaker_boost"] = value.into();
        }
        if let Some(value) = params.speed {
            settings["speed"] = value.into();
        }
        let mut payload = json!({
            "text":params.text,"model_id":params.model.as_deref().unwrap_or(&self.options.model),"voice_settings":settings,
        });
        if let Some(language) = params
            .language_code
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            payload["language_code"] = language.into();
        }
        self.request(Method::POST, &path, Some((self.format(params), &payload)))
            .await
    }

    fn format<'a>(&'a self, params: &'a SpeechParams) -> &'a str {
        params
            .output_format
            .as_deref()
            .unwrap_or(&self.options.output_format)
    }

    async fn request(
        &self,
        method: Method,
        path: &[&str],
        audio: Option<(&str, &Value)>,
    ) -> Result<Incoming, HttpError> {
        for attempt in 0..=3 {
            let mut request = self.http.request(method.clone(), path)?;
            if let Some((format, payload)) = audio {
                request = request.query(&[("output_format", format)]).json(payload);
            }
            let response = send(request).await?;
            let status = response.status();
            if status.is_success() {
                return Ok(response);
            }
            if attempt == 3 || !matches!(status.as_u16(), 429 | 503) {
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
impl SpeechProvider for ElevenLabs {
    fn name(&self) -> &str {
        "elevenlabs"
    }

    async fn synthesize(&self, params: &SpeechParams) -> Result<SpeechResult, HttpError> {
        let audio = body(self.audio(params, false).await?).await?;
        if audio.is_empty() {
            return Err(HttpError::InvalidResponse);
        }
        Ok(SpeechResult {
            audio,
            content_type: content_type(self.format(params)).to_owned(),
        })
    }

    async fn stream(&self, params: &SpeechParams) -> Result<AudioStream, HttpError> {
        let response = self.audio(params, true).await?;
        if response
            .content_length()
            .is_some_and(|length| length > MAX_STREAM_BYTES as u64)
        {
            return Err(HttpError::InvalidResponse);
        }
        Ok(Box::pin(stream::try_unfold(
            (response, 0usize),
            |(mut response, seen)| async move {
                let chunk = response.chunk().await.map_err(|error| {
                    if error.is_timeout() {
                        HttpError::TimedOut
                    } else {
                        HttpError::Unavailable
                    }
                })?;
                if let Some(chunk) = chunk {
                    if chunk.len() > MAX_STREAM_BYTES - seen {
                        return Err(HttpError::InvalidResponse);
                    }
                    let seen = seen + chunk.len();
                    return Ok(Some((chunk.to_vec(), (response, seen))));
                }
                if seen == 0 {
                    return Err(HttpError::InvalidResponse);
                }
                Ok(None)
            },
        )))
    }

    async fn list_voices(&self) -> Result<Vec<Voice>, HttpError> {
        let data =
            json::<VoiceList>(self.request(Method::GET, &["v1", "voices"], None).await?).await?;
        Ok(data
            .voices
            .into_iter()
            .map(|voice| Voice {
                voice_id: voice.voice_id,
                name: voice.name,
                category: voice.category,
                labels: voice.labels,
                languages: None,
                preview_url: voice.preview_url,
            })
            .collect())
    }
}

#[derive(Deserialize)]
struct VoiceList {
    voices: Vec<ElevenVoice>,
}

#[derive(Deserialize)]
struct ElevenVoice {
    voice_id: String,
    name: String,
    category: Option<String>,
    labels: Option<BTreeMap<String, String>>,
    preview_url: Option<String>,
}

fn in_unit_range(value: f64) -> bool {
    (0.0..=1.0).contains(&value)
}

fn content_type(format: &str) -> &'static str {
    match format {
        "pcm_16000" | "pcm_22050" | "pcm_24000" | "pcm_44100" => "audio/pcm",
        "ulaw_8000" => "audio/basic",
        "opus" => "audio/opus",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        _ => "audio/mpeg",
    }
}
