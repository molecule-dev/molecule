use std::sync::{Arc, Mutex};

use futures_util::stream;
use molecule_api::{
    ai::{AI, AiProvider, Block, Chat, ChatStream, Content, Event},
    ai_speech::{SPEECH, SpeechProvider, SpeechRecording, TranscribeParams, TranscriptionFormat},
    bond::Registry,
    http::HttpError,
};
use molecule_api_ai_google::Google;
use molecule_api_ai_speech_llm::{LlmSpeech, Options, media_type, parse_speaker_lines};

#[tokio::test]
async fn llm_speech_sends_audio_and_produces_labelled_segments_without_acoustic_timestamps() {
    let registry = Arc::new(Registry::default());
    let capture = Arc::new(Fixture::default());
    registry.bond(AI, capture.clone());
    let speech = LlmSpeech::new(
        &registry,
        Options {
            model: Some("rust-default-model".into()),
            language: Some("en".into()),
            instructions: Some("Preserve product names.".into()),
            ..Options::default()
        },
    );
    registry.bond(SPEECH, Arc::new(speech));
    let provider = registry.require(SPEECH).unwrap();
    assert_eq!(provider.name(), "llm");
    let query = TranscribeParams {
        recording: SpeechRecording {
            filename: Some("rust-fixture.FLAC".into()),
            audio: vec![0, 1, 2, 255],
            model: Some("rust-explicit-model".into()),
            prompt: Some("Rust".into()),
            ..SpeechRecording::default()
        },
        diarize: Some(true),
        max_speakers: Some(2),
        ..TranscribeParams::default()
    };
    let response = provider.transcribe(&query).await.unwrap();
    assert_eq!(response.text, "First test. More words.\nSecond test.");
    assert_eq!(response.language.as_deref(), Some("en"));
    assert!(response.duration.is_none() && response.words.is_none());
    let segments = response.segments.unwrap();
    assert_eq!(segments[0].speaker.as_deref(), Some("speaker_0"));
    assert_eq!(segments[1].speaker.as_deref(), Some("speaker_1"));
    assert!(
        segments
            .iter()
            .all(|segment| segment.start == 0.0 && segment.end == 0.0)
    );
    let request = &capture.requests.lock().unwrap()[0];
    assert_eq!(request.model.as_deref(), Some("rust-explicit-model"));
    assert_eq!(request.max_tokens, Some(1024));
    assert!(request.temperature.is_none());
    assert!(request.tools.is_empty() && request.server_tools.is_empty());
    let system = request.system.as_deref().unwrap();
    assert!(system.contains("There are at most 2 speakers."));
    assert!(system.ends_with("- Preserve product names."));
    let Content::Blocks(blocks) = &request.messages[0].content else {
        panic!("audio and prompt blocks expected");
    };
    assert!(
        matches!(&blocks[0], Block::Audio { media_type, data } if media_type == "audio/flac" && data == "AAEC/w==")
    );
    assert!(
        matches!(&blocks[1], Block::Text { text } if text == "Transcribe this audio. The speech is expected to be in \"en\". Context and spellings to expect: Rust")
    );
}

#[tokio::test]
async fn llm_speech_refuses_timed_formats_and_handles_keyed_model_failures() {
    let registry = Arc::new(Registry::default());
    let capture = Arc::new(Fixture {
        reject: true,
        ..Fixture::default()
    });
    let provider = LlmSpeech::new(
        &registry,
        Options {
            provider: Some(capture.clone()),
            ..Options::default()
        },
    );
    let invalid = TranscribeParams {
        recording: SpeechRecording {
            response_format: Some(TranscriptionFormat::Vtt),
            ..SpeechRecording::default()
        },
        ..TranscribeParams::default()
    };
    assert_eq!(
        provider
            .transcribe_audio(&invalid)
            .await
            .err()
            .unwrap()
            .kind,
        HttpError::InvalidRequest
    );
    assert!(capture.requests.lock().unwrap().is_empty());
    let result = provider
        .transcribe_audio(&TranscribeParams::default())
        .await
        .err()
        .unwrap();
    assert_eq!(result.kind, HttpError::InvalidResponse);
    assert_eq!(
        result.error_key.as_deref(),
        Some("ai.error.modelUnavailable")
    );
    assert_eq!(media_type(Some("rust-speech.M4a")), "audio/mp4");
    assert_eq!(media_type(None), "audio/wav");
    assert!(parse_speaker_lines("Plain speech.").is_none());
}

#[tokio::test]
#[ignore = "requires one configured Gemini audio call and a synthetic rust fixture WAV"]
async fn gemini_live_llm_speech_transcribes_a_synthetic_recording() {
    let path = std::env::var("MOLECULE_TEST_RUST_SPEECH_WAV")
        .expect("set the synthetic Rust WAV fixture path");
    assert!(
        std::path::Path::new(&path)
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("rust-") && name.ends_with(".wav"))
    );
    let audio =
        std::fs::read(path).unwrap_or_else(|_| panic!("could not read synthetic speech fixture"));
    assert!(audio.starts_with(b"RIFF") && audio.len() < 512 * 1024);
    let registry = Arc::new(Registry::default());
    let gemini = Google::from_env()
        .unwrap_or_else(|_| panic!("Gemini fixture configuration is unavailable"));
    registry.bond(AI, Arc::new(gemini));
    let provider = LlmSpeech::new(
        &registry,
        Options {
            model: Some("gemini-3.8-flash".into()),
            ..Options::default()
        },
    );
    let response = provider
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio,
                filename: Some("rust-synthetic-transcript.wav".into()),
                ..SpeechRecording::default()
            },
            language: Some("en".into()),
            ..TranscribeParams::default()
        })
        .await
        .unwrap_or_else(|error| panic!("Gemini synthetic audio contract failed ({error})"));
    let normalized = response.text.to_ascii_lowercase();
    assert!(
        normalized.contains("lamp") && normalized.contains("blue"),
        "Gemini did not transcribe the expected phrase"
    );
    assert_eq!(response.language.as_deref(), Some("en"));
}

#[derive(Default)]
struct Fixture {
    requests: Mutex<Vec<Chat>>,
    reject: bool,
}

impl AiProvider for Fixture {
    fn name(&self) -> &str {
        "rust-fixture"
    }

    fn chat(&self, chat: Chat) -> ChatStream<'_> {
        self.requests.lock().unwrap().push(chat);
        let events = if self.reject {
            vec![Ok(Event::Error {
                message: "fixture upstream error".into(),
                error_key: Some("ai.error.modelUnavailable".into()),
            })]
        } else {
            vec![
                Ok(Event::Text {
                    content: "\x60\x60\x60text\n**speaker_00**: First test.\nMore words.\n".into(),
                }),
                Ok(Event::Text {
                    content: "Speaker-1: Second test.\n\x60\x60\x60".into(),
                }),
            ]
        };
        Box::pin(stream::iter(events))
    }
}
