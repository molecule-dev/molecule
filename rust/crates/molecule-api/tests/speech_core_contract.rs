use std::sync::Arc;

use futures_util::{StreamExt, stream};
use molecule_api::{
    ai_speech::{
        AudioStream, Diarization, DiarizationSegment, DiarizeParams, SPEECH, SpeechClient,
        SpeechProvider, TranscribeStreamParams, TranscriptionFormat, TranscriptionStream,
        TranscriptionStreamEvent, TranscriptionWord, VoiceAudioFormat,
    },
    bond::Registry,
    http::HttpError,
};
use serde_json::json;

struct Fixture;

#[async_trait::async_trait]
impl SpeechProvider for Fixture {
    fn name(&self) -> &str {
        "rust-speech-fixture"
    }

    fn streaming_append_only(&self) -> bool {
        true
    }

    async fn transcribe_stream(
        &self,
        mut audio: AudioStream,
        params: TranscribeStreamParams,
    ) -> Result<TranscriptionStream, HttpError> {
        if params.cancellation.is_cancelled() {
            return Ok(Box::pin(stream::empty()));
        }
        assert_eq!(params.sample_rate_hz().get(), 16_000);
        assert_eq!(audio.next().await.transpose()?, Some(vec![0, 0]));
        Ok(Box::pin(stream::iter([
            TranscriptionStreamEvent::Delta {
                text: "rust ".into(),
            },
            TranscriptionStreamEvent::Final {
                text: "rust fixture".into(),
                words: Some(vec![TranscriptionWord {
                    word: "rust".into(),
                    start: 0.0,
                    end: 0.25,
                    speaker: Some("speaker_0".into()),
                }]),
            },
            TranscriptionStreamEvent::TurnEnd,
        ])))
    }

    async fn diarize(&self, _: &DiarizeParams) -> Result<Diarization, HttpError> {
        Ok(Diarization {
            segments: vec![DiarizationSegment {
                start: 0.0,
                end: 0.25,
                speaker: "speaker_0".into(),
            }],
        })
    }
}

#[tokio::test]
async fn speech_registry_scopes_streaming_transcription_and_diarization_to_the_application() {
    let registry = Registry::default();
    let other = Registry::default();
    let client = SpeechClient::new(&registry);
    let isolated = SpeechClient::new(&other);
    assert!(!client.has_provider());
    assert_eq!(
        client.require_provider().err().unwrap().to_string(),
        "AISpeech provider not configured. Bond a ai-speech provider first."
    );
    assert_eq!(
        registry.validate_bonds().unwrap_err().missing,
        ["ai-speech"]
    );
    registry.bond(SPEECH, Arc::new(Fixture));
    assert!(registry.validate_bonds().is_ok());
    assert!(!isolated.has_provider());
    isolated.set_provider(Arc::new(Fixture)).unwrap();
    assert!(isolated.has_provider());
    let provider = client.require_provider().unwrap();
    assert_eq!(provider.name(), "rust-speech-fixture");
    assert!(provider.streaming_append_only());
    assert!(provider.list_voices().await.is_err());
    assert_eq!(TranscriptionFormat::default(), TranscriptionFormat::Json);
    let formats = json!([
        "mp3_44100_128",
        "mp3_44100_192",
        "mp3_22050_32",
        "pcm_16000",
        "pcm_22050",
        "pcm_24000",
        "pcm_44100",
        "ulaw_8000",
        "opus",
        "aac",
        "flac"
    ]);
    assert_eq!(
        json!(serde_json::from_value::<Vec<VoiceAudioFormat>>(formats.clone()).unwrap()),
        formats
    );

    let params = TranscribeStreamParams::default();
    let input: AudioStream = Box::pin(stream::iter([Ok(vec![0, 0])]));
    let events = provider
        .transcribe_stream(input, params.clone())
        .await
        .unwrap();
    assert_eq!(
        json!(events.collect::<Vec<_>>().await),
        json!([
            {"type":"delta","text":"rust "},
            {"type":"final","text":"rust fixture","words":[{"word":"rust","start":0.0,"end":0.25,"speaker":"speaker_0"}]},
            {"type":"turn-end"},
        ])
    );
    params.cancellation.cancel();
    let input: AudioStream = Box::pin(stream::pending());
    assert!(
        provider
            .transcribe_stream(input, params)
            .await
            .unwrap()
            .next()
            .await
            .is_none()
    );
    assert!(serde_json::from_value::<TranscribeStreamParams>(json!({"sampleRate":0})).is_err());
    let diarization = provider.diarize(&DiarizeParams::default()).await.unwrap();
    assert_eq!(
        json!(diarization),
        json!({"segments":[{"start":0.0,"end":0.25,"speaker":"speaker_0"}]})
    );
}
