//! Batch transcription with a configured audio-capable chat model.

use std::sync::{Arc, LazyLock, Weak};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::StreamExt;
use molecule_api::{
    ai::{AI, AiProvider, Block, Chat, ChatError, Content, Event, Message, Role},
    ai_speech::{
        AudioStream, SpeechParams, SpeechProvider, SpeechResult, TranscribeParams, Transcription,
        TranscriptionFormat, TranscriptionSegment, Voice,
    },
    bond::Registry,
    http::{HttpError, ServiceError},
};
use regex_lite::Regex;

const MAX_AUDIO_BYTES: usize = 25 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 1024 * 1024;
const SYSTEM: &str = "You are a speech-to-text engine. Transcribe EXACTLY the words spoken in the audio.\n- Output only the transcript: no commentary, no markdown fences, no preamble.\n- Transcribe in the language spoken; do not translate, summarize or correct the speaker.\n- Inaudible words become a single \"?\" each — never guess a plausible word.\n- If the audio contains no speech, return an empty response.";
const LABELS: &str = "\n- Label who is speaking: start every line with \"speaker_<n>: \" where speakers are numbered 0, 1, 2, … in the order they first speak, and start a new line whenever the speaker changes.";

static SPEAKER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\**\s*speaker[_\s-]?(\d+)\s*\**\s*:\s*(.*)$").expect("static speaker marker")
});
static FENCES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)^\x60\x60\x60[A-Za-z]*\n(.*?)\n\x60\x60\x60$")
        .expect("static transcript fence")
});

#[derive(Default)]
pub struct Options {
    pub provider: Option<Arc<dyn AiProvider>>,
    pub model: Option<String>,
    pub language: Option<String>,
    pub instructions: Option<String>,
    pub max_output_tokens: Option<u32>,
}

pub struct LlmSpeech {
    registry: Weak<Registry>,
    options: Options,
}

impl LlmSpeech {
    pub fn new(registry: &Arc<Registry>, options: Options) -> Self {
        Self {
            registry: Arc::downgrade(registry),
            options,
        }
    }

    pub async fn transcribe_audio(
        &self,
        params: &TranscribeParams,
    ) -> Result<Transcription, ServiceError> {
        let audio = &params.recording;
        if matches!(
            audio.response_format,
            Some(TranscriptionFormat::Srt | TranscriptionFormat::Vtt)
        ) || audio.audio.len() > MAX_AUDIO_BYTES
            || audio
                .temperature
                .is_some_and(|temperature| !temperature.is_finite())
            || self.options.max_output_tokens == Some(0)
        {
            return Err(HttpError::InvalidRequest.into());
        }
        let provider = self
            .options
            .provider
            .clone()
            .or_else(|| self.registry.upgrade()?.get(AI))
            .ok_or(HttpError::InvalidConfiguration)?;
        let language = params
            .language
            .as_ref()
            .or(self.options.language.as_ref())
            .filter(|value| !value.is_empty());
        let input = Chat {
            messages: vec![Message {
                role: Role::User,
                content: Content::Blocks(vec![
                    Block::Audio {
                        media_type: media_type(audio.filename.as_deref()).into(),
                        data: STANDARD.encode(&audio.audio),
                    },
                    Block::Text {
                        text: user_prompt(language.map(String::as_str), audio.prompt.as_deref()),
                    },
                ]),
                reasoning: None,
            }],
            system: Some(system_prompt(params, self.options.instructions.as_deref())),
            model: audio
                .model
                .as_ref()
                .or(self.options.model.as_ref())
                .filter(|model| !model.is_empty())
                .cloned(),
            temperature: audio.temperature,
            max_tokens: Some(
                self.options
                    .max_output_tokens
                    .unwrap_or(audio.audio.len().div_ceil(64).clamp(1024, 32_000) as u32),
            ),
            ..Chat::default()
        };
        let mut events = provider.chat(input);
        let mut answer = String::new();
        while let Some(event) = events.next().await {
            match event {
                Ok(Event::Text { content }) => {
                    if answer.len().saturating_add(content.len()) > MAX_TEXT_BYTES {
                        return Err(HttpError::InvalidResponse.into());
                    }
                    answer.push_str(&content);
                }
                Ok(Event::Error { error_key, .. }) => {
                    let error_key = error_key.filter(|key| {
                        key.len() <= 100
                            && key.matches('.').count() >= 2
                            && key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'.')
                    });
                    return Err(ServiceError {
                        kind: HttpError::InvalidResponse,
                        error_key,
                        retry_after_seconds: None,
                    });
                }
                Err(ChatError::Transport(error)) => return Err(error.into()),
                Err(ChatError::Cancelled) => return Err(HttpError::TimedOut.into()),
                _ => {}
            }
        }
        let answer = answer.trim();
        let text = FENCES
            .captures(answer)
            .and_then(|capture| capture.get(1))
            .map_or(answer, |matched| matched.as_str());
        let segments = params
            .diarize
            .unwrap_or(false)
            .then(|| parse_speaker_lines(text))
            .flatten();
        let text = segments.as_ref().map_or_else(
            || text.to_owned(),
            |items| {
                items
                    .iter()
                    .map(|item| item.text.as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            },
        );
        Ok(Transcription {
            text,
            language: language.cloned(),
            segments,
            ..Transcription::default()
        })
    }
}

#[async_trait]
impl SpeechProvider for LlmSpeech {
    fn name(&self) -> &str {
        "llm"
    }

    async fn synthesize(&self, _params: &SpeechParams) -> Result<SpeechResult, HttpError> {
        Err(HttpError::InvalidRequest)
    }

    async fn stream(&self, _params: &SpeechParams) -> Result<AudioStream, HttpError> {
        Err(HttpError::InvalidRequest)
    }

    async fn list_voices(&self) -> Result<Vec<Voice>, HttpError> {
        Ok(Vec::new())
    }

    async fn transcribe(&self, params: &TranscribeParams) -> Result<Transcription, HttpError> {
        self.transcribe_audio(params)
            .await
            .map_err(|error| error.kind)
    }
}

pub fn media_type(filename: Option<&str>) -> &'static str {
    let extension = filename
        .unwrap_or_default()
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    match extension.as_str() {
        "mp3" | "mpga" | "mpeg" => "audio/mpeg",
        "m4a" | "mp4" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "webm" => "audio/webm",
        "flac" => "audio/flac",
        _ => "audio/wav",
    }
}

pub fn parse_speaker_lines(transcript: &str) -> Option<Vec<TranscriptionSegment>> {
    let mut segments: Vec<TranscriptionSegment> = Vec::new();
    for line in transcript
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        if let Some(capture) = SPEAKER.captures(line) {
            let digits = capture[1].trim_start_matches('0');
            let speaker = format!("speaker_{}", if digits.is_empty() { "0" } else { digits });
            segments.push(segment(segments.len(), capture[2].trim(), Some(speaker)));
        } else if let Some(previous) = segments.last_mut() {
            previous.text.push(' ');
            previous.text.push_str(line);
        } else {
            segments.push(segment(0, line, None));
        }
    }
    segments
        .iter()
        .any(|part| part.speaker.is_some())
        .then_some(segments)
}

fn segment(id: usize, text: &str, speaker: Option<String>) -> TranscriptionSegment {
    TranscriptionSegment {
        id: id as u32,
        start: 0.0,
        end: 0.0,
        text: text.into(),
        speaker,
    }
}

fn system_prompt(params: &TranscribeParams, instructions: Option<&str>) -> String {
    let mut system = SYSTEM.to_owned();
    if params.diarize.unwrap_or(false) {
        system.push_str(LABELS);
        if let Some(speakers) = params.max_speakers.filter(|count| *count != 0) {
            system.push_str(&format!("\n- There are at most {speakers} speakers."));
        }
    }
    if let Some(instructions) = instructions.filter(|value| !value.is_empty()) {
        system.push_str("\n- ");
        system.push_str(instructions);
    }
    system
}

fn user_prompt(language: Option<&str>, context: Option<&str>) -> String {
    let mut prompt = "Transcribe this audio.".to_owned();
    if let Some(language) = language {
        prompt.push_str(&format!(" The speech is expected to be in \"{language}\"."));
    }
    if let Some(context) = context.filter(|value| !value.is_empty()) {
        prompt.push_str(" Context and spellings to expect: ");
        prompt.push_str(context);
    }
    prompt
}
