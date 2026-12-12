use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Json, Router,
    body::to_bytes,
    extract::Request,
    http::{StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use bytes::Bytes;
use futures_util::{TryStreamExt, stream};
use molecule_api::{
    ai_speech::{
        SPEECH, SpeechParams, SpeechProvider, SpeechRecording, SynthesisParams,
        TimestampGranularity, TranscribeParams, TranscriptionFormat, TtsAudioFormat,
    },
    bond::Registry,
    http::HttpError,
};
use molecule_api_ai_speech_openai::{OpenAiSpeech, Options};
use serde_json::{Value, json};
use tokio::net::TcpListener;

const SYNTHETIC_KEY: &str = "rust-synthetic-openai-speech";
const SYNTHETIC_AUDIO: &[u8] = b"rust-synthetic-audio-bytes";

async fn start(router: Router) -> (OpenAiSpeech, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let options = Options {
        base_url: format!("http://{}/fixture", listener.local_addr().unwrap()),
        ..Options::default()
    };
    let fixture = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (OpenAiSpeech::new(SYNTHETIC_KEY, options).unwrap(), fixture)
}

#[tokio::test]
async fn openai_speech_sends_typed_audio_formats_and_retries_only_transient_statuses() {
    let calls = Arc::new(AtomicUsize::new(0));
    let router = Router::new().route("/fixture/v1/audio/speech", post({
        let calls = Arc::clone(&calls);
        move |headers: http::HeaderMap, Json(body): Json<Value>| {
            let calls = Arc::clone(&calls);
            async move {
                assert_eq!(headers[header::AUTHORIZATION], format!("Bearer {SYNTHETIC_KEY}"));
                match body["input"].as_str().unwrap() {
                    "rust-synthetic narration" => {
                        assert_eq!(body, json!({"model":"gpt-4o-mini-tts","input":"rust-synthetic narration","voice":"nova","response_format":"wav","speed":1.25,"instructions":"Read clearly."}));
                        let round = calls.fetch_add(1, Ordering::SeqCst);
                        if round < 2 {
                            let status = [StatusCode::TOO_MANY_REQUESTS, StatusCode::from_u16(529).unwrap()][round];
                            return (status, [(header::RETRY_AFTER, "0")], "rust transient fixture").into_response();
                        }
                    }
                    "rust-synthetic stream" => {
                        assert_eq!(body, json!({"model":"tts-1","input":"rust-synthetic stream","voice":"alloy","response_format":"mp3","speed":1.0}));
                    }
                    "rust-synthetic rejected" => {
                        return (StatusCode::UNAUTHORIZED, "rust-synthetic error with fake credential content").into_response();
                    }
                    other => panic!("unexpected synthetic input {other}"),
                }
                ([(header::CONTENT_TYPE, "application/octet-stream")], SYNTHETIC_AUDIO).into_response()
            }
        }
    }));
    let (openai, fixture) = start(router).await;
    let registry = Registry::default();
    registry.bond_named(SPEECH, "openai", Arc::new(openai));
    let provider = registry.get_named(SPEECH, "openai").unwrap();
    let result = provider
        .synthesize_text(&SynthesisParams {
            input: "rust-synthetic narration".to_owned(),
            model: Some("gpt-4o-mini-tts".to_owned()),
            voice: Some("nova".to_owned()),
            response_format: Some(TtsAudioFormat::Wav),
            speed: Some(1.25),
            instructions: Some("Read clearly.".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(result.audio, SYNTHETIC_AUDIO);
    assert_eq!(result.content_type, "audio/wav");
    let data: Vec<Vec<u8>> = provider
        .stream(&SpeechParams {
            text: "rust-synthetic stream".to_owned(),
            ..SpeechParams::default()
        })
        .await
        .unwrap()
        .try_collect()
        .await
        .unwrap();
    assert_eq!(data.concat(), SYNTHETIC_AUDIO);
    let rejected = provider
        .synthesize(&SpeechParams {
            text: "rust-synthetic rejected".to_owned(),
            ..SpeechParams::default()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(rejected, HttpError::Rejected(401));
    assert_eq!(
        provider
            .synthesize_text(&SynthesisParams {
                input: "rust fixture".to_owned(),
                speed: Some(8.0),
                ..SynthesisParams::default()
            })
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );
    fixture.abort();
}

#[derive(Default)]
struct WireForm {
    audio_name: String,
    audio: Bytes,
    fields: BTreeMap<String, Vec<String>>,
}

impl WireForm {
    fn values(&self, name: &str) -> &[String] {
        self.fields.get(name).map_or(&[], Vec::as_slice)
    }
}

async fn read_form(request: Request) -> WireForm {
    assert_eq!(
        request.headers()[header::AUTHORIZATION],
        format!("Bearer {SYNTHETIC_KEY}")
    );
    let boundary =
        multer::parse_boundary(request.headers()[header::CONTENT_TYPE].to_str().unwrap()).unwrap();
    let body = to_bytes(request.into_body(), 32_768).await.unwrap();
    let mut multipart = multer::Multipart::new(
        stream::once(async move { Ok::<_, std::io::Error>(body) }),
        boundary,
    );
    let mut form = WireForm::default();
    while let Some(field) = multipart.next_field().await.unwrap() {
        let name = field.name().unwrap().to_owned();
        if name == "file" {
            form.audio_name = field.file_name().unwrap().to_owned();
            form.audio = field.bytes().await.unwrap();
        } else {
            form.fields
                .entry(name)
                .or_default()
                .push(field.text().await.unwrap());
        }
    }
    assert_eq!(form.audio, SYNTHETIC_AUDIO);
    form
}

#[tokio::test]
async fn openai_speech_transcribes_and_translates_audio_with_exact_multipart_fields() {
    let speech = Router::new()
        .route(
            "/fixture/v1/audio/transcriptions",
            post(|request: Request| async move {
                let form = read_form(request).await;
                assert_eq!(form.audio_name, "rust-voice.wav");
                assert_eq!(form.values("model"), ["whisper-1"]);
                assert_eq!(form.values("response_format"), ["verbose_json"]);
                assert_eq!(form.values("language"), ["es"]);
                assert_eq!(form.values("prompt"), ["rust prompt"]);
                assert_eq!(form.values("temperature"), ["0.3"]);
                assert_eq!(
                    form.values("timestamp_granularities[]"),
                    ["word", "segment"]
                );
                Json(json!({"text":"prueba","language":"spanish","duration":0.8,
                "segments":[{"id":0,"start":0.1,"end":0.7,"text":"prueba","tokens":[1,2]}],
                "words":[{"word":"prueba","start":0.1,"end":0.7}]}))
            }),
        )
        .route(
            "/fixture/v1/audio/translations",
            post(|request: Request| async move {
                let form = read_form(request).await;
                assert_eq!(form.audio_name, "audio.wav");
                assert_eq!(form.values("model"), ["whisper-1"]);
                assert!(form.values("language").is_empty());
                assert!(form.values("timestamp_granularities[]").is_empty());
                if form.values("response_format") == ["vtt"] {
                    return "WEBVTT\n\n00:00.000 --> 00:00.800\nTest".into_response();
                }
                assert_eq!(form.values("response_format"), ["verbose_json"]);
                Json(json!({"text":"Test", "language":"english", "duration":0.8,
                "segments":[{"id":0,"start":0.1,"end":0.7,"text":"Test"}],
                "words":[{"word":"Test","start":0.1,"end":0.7}]}))
                .into_response()
            }),
        );
    let (provider, fixture) = start(speech).await;
    let transcription = provider
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: SYNTHETIC_AUDIO.to_vec(),
                filename: Some("rust-voice.wav".to_owned()),
                prompt: Some("rust prompt".to_owned()),
                temperature: Some(0.3),
                ..SpeechRecording::default()
            },
            language: Some("es".to_owned()),
            timestamp_granularity: Some(TimestampGranularity::Both),
            ..TranscribeParams::default()
        })
        .await
        .unwrap();
    assert_eq!(transcription.text, "prueba");
    assert_eq!(transcription.language.as_deref(), Some("spanish"));
    assert_eq!(transcription.duration, Some(0.8));
    assert_eq!(transcription.segments.unwrap()[0].start, 0.1);
    assert_eq!(transcription.words.unwrap()[0].word, "prueba");
    let recording = SpeechRecording {
        audio: SYNTHETIC_AUDIO.to_vec(),
        ..SpeechRecording::default()
    };
    let translation = provider.translate(&recording).await.unwrap();
    assert_eq!(translation.text, "Test");
    assert_eq!(translation.segments.unwrap()[0].text, "Test");
    assert!(translation.words.is_none());
    let subtitles = provider
        .translate(&SpeechRecording {
            response_format: Some(TranscriptionFormat::Vtt),
            ..recording
        })
        .await
        .unwrap();
    assert!(subtitles.text.starts_with("WEBVTT"));
    assert!(subtitles.segments.is_none());
    fixture.abort();
}

#[tokio::test]
#[ignore = "requires the configured OpenAI credential and sends one synthetic audio sample"]
async fn openai_live_speech_synthesizes_transcribes_and_translates_one_synthetic_sample() {
    let key = std::env::var("OPENAI_API_KEY").expect("configure OpenAI API key");
    let provider = OpenAiSpeech::new(&key, Options::default()).unwrap();
    let speech = provider
        .synthesize_text(&SynthesisParams {
            input: "Esta es una prueba breve del sistema de audio.".to_owned(),
            response_format: Some(TtsAudioFormat::Wav),
            ..SynthesisParams::default()
        })
        .await
        .unwrap();
    assert_eq!(speech.content_type, "audio/wav");
    assert!(speech.audio.starts_with(b"RIFF"));
    assert_eq!(&speech.audio[8..12], b"WAVE");
    let recording = SpeechRecording {
        audio: speech.audio,
        filename: Some("rust-synthetic-test.wav".to_owned()),
        ..SpeechRecording::default()
    };
    let result = provider
        .transcribe(&TranscribeParams {
            recording: recording.clone(),
            language: Some("es".to_owned()),
            timestamp_granularity: Some(TimestampGranularity::Both),
            ..TranscribeParams::default()
        })
        .await
        .unwrap();
    assert!(result.text.to_lowercase().contains("prueba"));
    assert!(result.duration.is_some_and(|duration| duration > 0.0));
    assert!(result.segments.is_some_and(|segments| !segments.is_empty()));
    assert!(result.words.is_some_and(|words| !words.is_empty()));
    let translation = provider.translate(&recording).await.unwrap();
    let translated = translation.text.to_lowercase();
    assert!(translated.contains("test") && translated.contains("audio"));
    assert!(translation.duration.is_some_and(|duration| duration > 0.0));
}
